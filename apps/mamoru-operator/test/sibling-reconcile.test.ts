// otto/mamoru#309 (b), review r1 of #227 and the security review of its fix: an unfinished sibling enable is never
// failed by the clock alone (a signed Safe tx with no deadline stays valid while its nonce is unspent), never left stuck
// (resent, bounded), and decided terminally only at Ethereum's finalized block.
import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { TransactionNotFoundError, TransactionReceiptNotFoundError, type Hex } from 'viem'
import { RECOVERY_MODULE, type GuardianFollow } from '@mamoru/account/guardian'
import { BridgeOut, SIBLING_RESENDS, UNCONFIRMED_GIVEUP_MS, type StoredSibling } from '../src/bridge-out.ts'
import { HttpError } from '../src/operator.ts'

const SAFE = '0x0000000000000000000000000000000000000aaa' as const
const TX = `0x${'ab'.repeat(32)}` as Hex
const HASH = `0x${'11'.repeat(32)}` as Hex
const T0 = Date.parse('2026-11-02T20:00:00Z')
const SUCCESS = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e'
const FAILURE = '0x23428b18acfb3ea64b08dc0c1d296ea9c09702c09083ca5272e64d115b687d23'

type Chain = { enabled: boolean; nonceFinal: bigint; receipt: 'none' | 'success' | 'reverted' | 'error'; execLog: 'none' | 'success' | 'failure'; finalized: bigint; sendLands: boolean; pending?: boolean; sendThrowsAfterSign?: boolean }

function make(stored: Partial<StoredSibling>, chain: Chain, now: () => number) {
  const dir = mkdtempSync(join(tmpdir(), 'mamoru-sib-'))
  const c: StoredSibling = { id: 'p', safe: SAFE, safeNonce: '0', safeTxHash: HASH, permissionId: `0x${'22'.repeat(32)}`, sessionKey: '0x0000000000000000000000000000000000000bbb', capUsdc: '1', fromBlock: '5', state: 'unconfirmed', sentAt: new Date(T0).toISOString(), execData: '0xdeadbeef', resends: 0, at: new Date(T0).toISOString(), ...stored }
  writeFileSync(join(dir, 'bridge-out.json'), JSON.stringify({ routes: {}, spent: { day: '', wei: '0' }, moves: {}, siblings: { k: c } }))
  const sent: Hex[] = []
  const l1 = {
    getBlockNumber: async () => 100n,
    getBlock: async () => ({ number: chain.finalized, timestamp: 0n }),
    getGasPrice: async () => 1_000_000n,
    getBalance: async () => 10n ** 18n,
    estimateGas: async () => 1_000_000n,
    call: async () => ({ data: `0x${'1'.padStart(64, '0')}` }),
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'isPermissionEnabled') return chain.enabled
      if (functionName === 'nonce') return chain.nonceFinal
      throw new Error(functionName)
    },
    getCode: async () => '0x6080',
    getLogs: async () => (chain.execLog === 'none' ? [] : [{ topics: [chain.execLog === 'success' ? SUCCESS : FAILURE, HASH], data: '0x', transactionHash: TX, blockNumber: 42n }]),
    getTransaction: async ({ hash }: { hash: Hex }) => {
      if (chain.pending) return { hash }
      throw new TransactionNotFoundError({ hash })
    },
    getTransactionReceipt: async ({ hash }: { hash: Hex }) => {
      if (chain.receipt === 'error') throw new Error('provider down')
      if (chain.receipt === 'none') throw new TransactionReceiptNotFoundError({ hash })
      return { status: chain.receipt, logs: [], transactionHash: hash, gasUsed: 1n, effectiveGasPrice: 1n }
    },
  }
  const relayer = {
    address: '0x0000000000000000000000000000000000000001' as const,
    send: async (tx: { data?: Hex }, onSent?: (h: Hex) => void, _onSending?: unknown, onSigned?: (h: Hex, n: number) => void) => {
      sent.push(tx.data!)
      onSigned?.(TX, 0)
      if (chain.sendThrowsAfterSign) throw new Error('provider accepted it, then the call timed out')
      onSent?.(TX)
      if (chain.sendLands) chain.enabled = true
      return { hash: TX, receipt: { status: chain.sendLands ? 'success' : 'reverted', blockNumber: 77n, logs: chain.sendLands ? [{ address: SAFE, topics: [SUCCESS, HASH], data: '0x' }] : [], gasUsed: 1n, effectiveGasPrice: 1n } as never }
    },
  }
  const start = () => {
    const bo = new BridgeOut(l1 as never, relayer, dir, fetch, now, undefined, () => true)
    bo.siblingGuardians = async () => null
    return bo
  }
  return { bo: start(), /** Another process, from what the disk has. */ start, sent, journal: () => JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8')).siblings.k as StoredSibling }
}

const base: Chain = { enabled: false, nonceFinal: 0n, receipt: 'none', execLog: 'none', finalized: 50n, sendLands: false }

describe('sibling enable reconciliation', () => {
  test('the session enabled: done', async () => {
    const m = make({}, { ...base, enabled: true }, () => T0 + 60_000)
    await m.bo.tick()
    expect(m.journal().state).toBe('done')
  })

  test("the Safe's ExecutionFailure at the finalized block: failed", async () => {
    const m = make({ l1Tx: TX }, { ...base, execLog: 'failure' }, () => T0 + 60_000)
    await m.bo.tick()
    expect(m.journal().state).toBe('failed')
  })

  test('the signed nonce taken by another tx (at the finalized block): failed', async () => {
    const m = make({ l1Tx: TX }, { ...base, nonceFinal: 1n }, () => T0 + 60_000)
    await m.bo.tick()
    expect(m.journal().state).toBe('failed')
  })

  test('nothing finalized yet past the send: no terminal decision', async () => {
    const m = make({ l1Tx: TX, fromBlock: '60' }, { ...base, nonceFinal: 1n, execLog: 'failure' }, () => T0 + 60_000)
    await m.bo.tick()
    expect(m.journal().state).toBe('unconfirmed')
  })

  test('the clock alone never fails it: a dropped send is resent with the same signature, and lands', async () => {
    const m = make({ l1Tx: TX }, { ...base, sendLands: true }, () => T0 + UNCONFIRMED_GIVEUP_MS + 1)
    await m.bo.tick()
    expect(m.sent).toEqual(['0xdeadbeef'])
    expect(m.journal().state).toBe('done')
  })

  test('a reverted send is unconfirmed, not failed; resent at most SIBLING_RESENDS times, then alerted and kept blocking', async () => {
    let now = T0 + 60_000
    const m = make({ l1Tx: TX }, { ...base, receipt: 'reverted' }, () => now)
    for (let i = 0; i < SIBLING_RESENDS + 2; i++) {
      await m.bo.tick()
      now += UNCONFIRMED_GIVEUP_MS + 1
    }
    expect(m.sent.length).toBe(SIBLING_RESENDS)
    expect(m.journal().state).toBe('unconfirmed')
  })

  test('a provider error decides nothing', async () => {
    const m = make({ l1Tx: TX }, { ...base, receipt: 'error' }, () => T0 + UNCONFIRMED_GIVEUP_MS + 1)
    await m.bo.tick()
    expect(m.sent).toEqual([])
    expect(m.journal().state).toBe('unconfirmed')
  })

  test('a failed row whose tx landed late becomes done', async () => {
    const m = make({ l1Tx: TX, state: 'failed' }, { ...base, enabled: true }, () => T0 + 60_000)
    await m.bo.tick()
    expect(m.journal().state).toBe('done')
  })
})

describe('sibling resend guards (security review of #227)', () => {
  test('a resend refused before the send (simulation) consumes no resend and is tried again later', async () => {
    let now = T0 + UNCONFIRMED_GIVEUP_MS + 1
    const m = make({ l1Tx: TX }, { ...base, sendLands: true }, () => now)
    ;(m.bo as unknown as { l1: { call: () => Promise<unknown> } }).l1.call = async () => { throw new Error('refused') }
    await m.bo.tick()
    expect(m.sent).toEqual([])
    expect(m.journal().resends ?? 0).toBe(0)
    ;(m.bo as unknown as { l1: { call: () => Promise<unknown> } }).l1.call = async () => ({ data: `0x${'1'.padStart(64, '0')}` })
    now += 60_000
    await m.bo.tick()
    expect(m.sent.length).toBe(1)
    expect(m.journal().state).toBe('done')
  })

  // Spec 018 RC-14.
  test('otto/mamoru#613: it is asked whether Mamoru may still start there before a resend: refused or not known, nothing goes and nothing is counted', async () => {
    let now = T0 + UNCONFIRMED_GIVEUP_MS + 1
    const m = make({ l1Tx: TX }, { ...base, sendLands: true }, () => now)
    const asked: [string, boolean, bigint][] = []
    m.bo.siblingGuardians = async (a, { made, nonce }) => (asked.push([a.accountKey, made, nonce]), Promise.reject(new Error('the file that left the home is there')))
    await m.bo.tick()
    expect([m.sent, m.journal().resends ?? 0, m.journal().state, asked]).toEqual([[], 0, 'unconfirmed', [['k', true, 0n]]])
    m.bo.siblingGuardians = async () => null
    now += 60_000
    await m.bo.tick()
    expect([m.sent.length, m.journal().state]).toEqual([1, 'done'])
  })

  test('a resend above the gas ceiling is never sent', async () => {
    const m = make({ l1Tx: TX }, base, () => T0 + UNCONFIRMED_GIVEUP_MS + 1)
    ;(m.bo as unknown as { l1: { estimateGas: () => Promise<bigint> } }).l1.estimateGas = async () => 5_000_000n
    await m.bo.tick()
    expect(m.sent).toEqual([])
  })

  test('a reverted send is not resent before the interval', async () => {
    const m = make({ l1Tx: TX }, { ...base, receipt: 'reverted' }, () => T0 + 60_000)
    await m.bo.tick()
    expect(m.sent).toEqual([])
    expect(m.journal().state).toBe('unconfirmed')
  })
})

// otto/mamoru#613 (spec 018 RC-13, RC-14): what an enable that also changes the guardians there does later than its send.
describe('an enable with the guardians of the home', () => {
  const FILE = '0x5A7ef1f1f1f1f1f1f1f1f1f1f1f1f1f1F1F1F1F1' as const
  const guardians: GuardianFollow = { module: RECOVERY_MODULE, enable: true, drop: [], add: [FILE] }
  const with_ = (stored: Partial<StoredSibling>, chain: Partial<Chain>, now: () => number = () => T0 + UNCONFIRMED_GIVEUP_MS + 1) => {
    const m = make({ l1Tx: TX, ...stored }, { ...base, ...chain }, now)
    const set: unknown[] = []
    m.bo.siblingGuardiansSet = (...a) => void set.push(a)
    return { ...m, set }
  }

  test('sent again only while the home still has them; not known is not yet', async () => {
    const same = with_({ guardians }, { sendLands: true })
    same.bo.siblingGuardians = async ({ accountKey }) => (accountKey === 'k' ? { ...guardians } : null)
    await same.bo.tick()
    expect([same.sent.length, same.journal().state, same.set]).toEqual([1, 'done', [['k', guardians]]])
    // The file was taken off, another took its place, or nobody could read it: nothing leaves, and nothing is counted.
    for (const now of [async () => null, async () => ({ ...guardians, add: [SAFE] }), async () => Promise.reject(new Error('later'))]) {
      const m = with_({ guardians }, { sendLands: true })
      m.bo.siblingGuardians = now
      await m.bo.tick()
      expect([m.sent, m.journal().state, m.journal().resends ?? 0, m.set]).toEqual([[], 'unconfirmed', 0, []])
    }
    // One that changes none goes only while it needs none.
    for (const [now, want] of [[null, [1, 'done']], [guardians, [0, 'unconfirmed']]] as const) {
      const none = with_({}, { sendLands: true })
      none.bo.siblingGuardians = async () => now
      await none.bo.tick()
      expect([none.sent.length, none.journal().state, none.set]).toEqual([...want, []])
    }
  })

  test('while it is held back ops is told once, not each minute, and again if it is held a second time; a read that failed is no reason', async () => {
    const said: string[] = []
    const log = spyOn(console, 'error').mockImplementation((line: string) => void (line.includes('[alert]') && said.push(line)))
    try {
      let now = T0 + UNCONFIRMED_GIVEUP_MS + 1
      const m = with_({ guardians }, { sendLands: true }, () => now)
      const pass = async (answer: () => Promise<GuardianFollow | null>, times = 1) => {
        m.bo.siblingGuardians = answer
        // As late as it is asked at most.
        for (let i = 0; i < times; i++, now += 3_600_000) await m.bo.tick()
        return said.splice(0).map((l) => l.split('is not sent again: ')[1])
      }
      const refuses = (status: number, code: string) => () => Promise.reject(new HttpError(status, code, 'no'))
      expect(await pass(refuses(503, 'SIBLING_UNAVAILABLE'), 2)).toEqual([])
      expect(await pass(refuses(409, 'SIBLING_FILE_THERE'), 3)).toEqual(['SIBLING_FILE_THERE'])
      // Another process knows that ops was told.
      m.bo = m.start()
      expect(await pass(refuses(409, 'SIBLING_FILE_THERE'), 2)).toEqual([])
      expect(await pass(async () => null, 2)).toEqual([])
      // It may go, and what it needs to go is not there.
      ;(m.bo as unknown as { l1: { call: () => Promise<unknown> } }).l1.call = async () => Promise.reject(new Error('refused'))
      expect(await pass(async () => guardians)).toEqual([])
      expect(await pass(async () => null, 2)).toEqual(['the recovery of the account changed since it was signed'])
      expect([m.sent, m.journal().resends ?? 0]).toEqual([[], 0])
    } finally {
      log.mockRestore()
    }
  })

  test('that ops was told, and that it was let go, is on disk before anything goes by it: a save that fails is tried again', async () => {
    const said: string[] = []
    const log = spyOn(console, 'error').mockImplementation((line: string) => void (line.includes('is not sent again') && said.push(line)))
    try {
      let now = T0 + UNCONFIRMED_GIVEUP_MS + 1
      const m = with_({ guardians }, { sendLands: true }, () => now)
      const disk = (full: boolean) => {
        const bo = m.bo as unknown as { save?: () => void }
        if (!full) delete bo.save
        else bo.save = () => { throw new Error('ENOSPC') }
      }
      const pass = async (answer: GuardianFollow | null) => {
        m.bo.siblingGuardians = async () => answer
        await m.bo.tick()
        now += 3_600_000
        return [said.splice(0).length, m.journal().held, m.sent.length]
      }
      disk(true)
      // Held: ops is not told yet. Told once there is room, and not again by the next process.
      expect([await pass(null), await pass(null)]).toEqual([[0, undefined, 0], [0, undefined, 0]])
      disk(false)
      expect([await pass(null), await pass(null)]).toEqual([[1, true, 0], [0, true, 0]])
      m.bo = m.start()
      expect(await pass(null)).toEqual([0, true, 0])
      // Let go: it does not leave while the disk says that it is held, and held still it is the same as before, here and in the next process.
      disk(true)
      expect([await pass(guardians), await pass(guardians)]).toEqual([[0, true, 0], [0, true, 0]])
      disk(false)
      expect(await pass(null)).toEqual([0, true, 0])
      disk(true)
      expect(await pass(guardians)).toEqual([0, true, 0])
      m.bo = m.start()
      expect([await pass(null), await pass(guardians)]).toEqual([[0, true, 0], [0, undefined, 1]])
    } finally {
      log.mockRestore()
    }
  })

  test('while it is held back, or nobody can say, the home is asked after twice the time each time, up to an hour; one that may go starts again', async () => {
    for (const [name, answer] of [['held', async () => null], ['not read', async () => Promise.reject(new HttpError(503, 'SIBLING_UNAVAILABLE', 'no'))]] as const) {
      let now = T0 + UNCONFIRMED_GIVEUP_MS + 1
      const start = now
      const m = with_({ guardians }, { sendLands: true }, () => now)
      const asked: number[] = []
      const ask = (a: () => Promise<GuardianFollow | null>) => (m.bo.siblingGuardians = async () => (asked.push((now - start) / 60_000), a()))
      ask(answer)
      for (; now < start + 300 * 60_000; now += 60_000) await m.bo.tick()
      expect([name, asked.splice(0), m.sent]).toEqual([name, [0, 1, 3, 7, 15, 31, 63, 123, 183, 243], []])
      // A clock that was set back holds it no longer than that.
      now = start
      await m.bo.tick()
      expect([name, asked.splice(0)]).toEqual([name, [0]])
      // Another enable has a wait of its own.
      ;(m.bo as unknown as { journal: { siblings: Record<string, StoredSibling> } }).journal.siblings.k!.id += '-next'
      await m.bo.tick()
      expect([name, asked.splice(0)]).toEqual([name, [0]])
      // It may go, and what it needs to go is not there: nothing of that is a reason to ask later.
      const { l1 } = m.bo as unknown as { l1: { call: () => Promise<unknown> } }
      const { call } = l1
      l1.call = async () => Promise.reject(new Error('refused'))
      ask(async () => guardians)
      for (now = start + 3_600_000; now < start + 63 * 60_000; now += 60_000) await m.bo.tick()
      expect([name, asked.splice(0), m.sent]).toEqual([name, [60, 61, 62], []])
      l1.call = call
      await m.bo.tick()
      expect([name, asked, m.sent.length]).toEqual([name, [63], 1])
    }
  })

  test('one that ends while it was held back is not held any more', async () => {
    for (const [ends, chain] of [['done', { enabled: true }], ['failed', { nonceFinal: 1n }]] as const) {
      const m = with_({ guardians, held: true }, chain)
      await m.bo.tick()
      expect([m.journal().state, m.journal().held]).toEqual([ends, undefined])
    }
  })

  test('a row is done only once what that Safe has had is kept: until then each pass tells it again', async () => {
    for (const [stored, chain] of [[{}, { enabled: true }], [{ state: 'failed' }, { enabled: true }], [{}, { sendLands: true }]] as [Partial<StoredSibling>, Partial<Chain>][]) {
      const m = with_({ guardians, ...stored }, chain)
      m.bo.siblingGuardians = async () => guardians
      const states: string[] = []
      let full = true
      m.bo.siblingGuardiansSet = () => {
        states.push(m.journal().state)
        if (full) throw new Error('ENOSPC')
      }
      await m.bo.tick()
      const waits = m.journal().state
      full = false
      await m.bo.tick()
      expect([stored, chain, waits, new Set(states), m.journal().state]).toEqual([stored, chain, stored.state ?? 'unconfirmed', new Set([stored.state ?? 'unconfirmed']), 'done'])
    }
  })

  test('while the session is not listed yet each pass says that it ran', async () => {
    const chain = { ...base, execLog: 'success' as const }
    const m = with_({ guardians }, chain, () => T0 + 60_000)
    const live = (m.bo as unknown as { l1: { getBlock: () => Promise<unknown> } }).l1
    for (const number of [50n, 60n]) {
      live.getBlock = async () => ({ number, timestamp: 0n })
      await m.bo.tick()
    }
    expect(m.set).toEqual([['k', guardians], ['k', guardians]])
  })

  test('that Safe has had them from when it is seen to have run, however that is seen', async () => {
    const seen: [Partial<StoredSibling>, Partial<Chain>, unknown[]][] = [
      [{ guardians }, { enabled: true }, [['k', guardians]]],
      [{ guardians, state: 'failed' }, { enabled: true }, [['k', guardians]]],
      [{ guardians }, { execLog: 'success' }, [['k', guardians]]],
      [{ guardians }, { execLog: 'failure' }, []],
      [{ guardians }, { nonceFinal: 1n }, []],
    ]
    for (const [stored, chain, set] of seen) {
      const m = with_(stored, chain, () => T0 + 60_000)
      await m.bo.tick()
      expect([stored.state, chain, m.set]).toEqual([stored.state, chain, set])
    }
  })
})

describe('sibling review r2 of #227', () => {
  test('never signed for broadcast (crash after the deploy): failed after the give-up, never resent', async () => {
    let now = T0 + 60_000
    const m = make({ state: 'sending', deployTx: TX, l1Tx: undefined }, base, () => now)
    await m.bo.tick()
    expect(m.journal().state).toBe('sending')
    now = T0 + UNCONFIRMED_GIVEUP_MS + 1
    await m.bo.tick()
    expect(m.journal().state).toBe('failed')
    expect(m.sent).toEqual([])
  })

  test('a tx still pending in the mempool is not resent beside itself', async () => {
    const m = make({ l1Tx: TX }, { ...base, pending: true }, () => T0 + UNCONFIRMED_GIVEUP_MS + 1)
    await m.bo.tick()
    expect(m.sent).toEqual([])
    expect(m.journal().state).toBe('unconfirmed')
  })

  test('a provider that accepts the resend and then fails the call: counted once the hash is signed, stays unconfirmed', async () => {
    const m = make({ l1Tx: TX }, { ...base, sendThrowsAfterSign: true }, () => T0 + UNCONFIRMED_GIVEUP_MS + 1)
    await m.bo.tick()
    expect(m.sent.length).toBe(1)
    expect(m.journal().resends).toBe(1)
    expect(m.journal().state).toBe('unconfirmed')
  })
})
