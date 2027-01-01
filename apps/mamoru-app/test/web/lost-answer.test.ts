import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import type { BridgeOutView, OpView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'

// otto/mamoru#680: a signed action whose answer was lost. What came of it is found, never guessed.
type Lib = typeof import('../../src/web/lib/lost-answer.ts')
/** What the browser keeps: shared by its tabs, and still there when a page is loaded again. */
const store = new Map<string, string>()
const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) },
})
afterAll(() => (before ? Object.defineProperty(globalThis, 'localStorage', before) : delete (globalThis as { localStorage?: unknown }).localStorage))
let pages = 0
/** Another page of the same browser: the module as it starts. */
const page = async (): Promise<Lib> => (await import(`../../src/web/lib/lost-answer.ts?page=${++pages}`)) as Lib

const MIN = 60_000
const K = 'acct_5a7e'
const TO = `0x${'5a7e'.repeat(10)}` as const
const lost = () => new ApiRequestError(504, { error: 'x', code: 'SEND_UNKNOWN' })
const no = (status: number, code: string) => new ApiRequestError(status, { error: 'no', code })
const op = (opId: string, kind: OpView['kind'] = 'transfer', more: Partial<OpView> = {}): OpView => ({ opId, kind, state: 'submitted', updatedAt: new Date().toISOString(), ...more })

/** A clock that only moves when the search waits. It starts at the real time, as what is kept has an age. */
const clock = () => {
  let at = Date.now()
  return { now: () => at, wait: async (ms: number) => void (at += ms), to: (t: number) => void (at = t) }
}
type Clock = ReturnType<typeof clock>
/** An account whose history answers `says`, and when it was asked. */
function account(c: Clock, says: (read: number) => OpView[] | Error | Promise<OpView[]>) {
  const reads: number[] = []
  const api = {
    ops: async () => {
      reads.push(c.now())
      const v = await says(reads.length)
      if (v instanceof Error) throw v
      return { ops: v }
    },
  } as unknown as ApiClient
  return { api, reads, qc: new QueryClient() }
}
const what = (c: Clock, more: Partial<LostSend> = {}) => ({ id: 'p_mine', accountKey: K, kind: 'transfer' as const, amountUsdc: '50000000', preparedAt: c.now(), after: 0, ...more })
const until = async (done: () => boolean) => {
  for (let i = 0; i < 5_000 && !done(); i++) await new Promise((r) => setTimeout(r, 0))
  expect(done()).toBe(true)
}

let L: Lib
beforeEach(async () => {
  store.clear()
  L = await page()
})

describe('an approval is sent once', () => {
  test('an answer is the answer, and a refusal is a refusal: nothing is looked for or kept', async () => {
    const c = clock()
    const a = account(c, () => [])
    expect(await L.sendKept({ ...a, what: what(c), send: async () => 'op', clock: c })).toBe('op')
    const e = no(409, 'INSUFFICIENT_FUNDS')
    await expect(L.sendKept({ ...a, what: what(c), send: () => Promise.reject(e), clock: c })).rejects.toBe(e)
    expect([a.reads.length, store.size]).toEqual([0, 0])
  })

  test('its answer is lost: said once, looked for, and what is found is the answer', async () => {
    const c = clock()
    const mine = op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })
    const a = account(c, (n) => (n === 2 ? new Error('not read') : n < 4 ? [] : [mine]))
    let sent = 0
    let said = 0
    expect(await L.sendKept<unknown>({ ...a, what: what(c), send: () => (sent++, Promise.reject(lost())), onLost: () => void said++, clock: c })).toEqual(mine)
    expect([sent, said, a.reads.length, store.size]).toEqual([1, 1, 4, 0])
    // What was read is what the app has, without a second reading and without waiting for the balance.
    expect(a.qc.getQueryData<unknown>(queryKeys.ops(K))).toEqual({ ops: [mine] })
  })

  test('only an unknown send is a lost answer', () => {
    expect(L.answerLost(lost())).toBe(true)
    for (const e of [new TypeError('Failed to fetch'), no(503, 'OPERATOR_UNAVAILABLE'), no(504, 'GUARDIAN_UNKNOWN'), null]) expect(L.answerLost(e)).toBe(false)
  })
})

describe('which operation it became', () => {
  const at = Date.now()
  const mine = { id: 'p_mine', kind: 'transfer' as const, amountUsdc: '50000000', after: 2, at }

  test('the one that names this approval, and no other that looks like it', () => {
    // The same withdrawal, approved on another device a moment before.
    const other = op('own-3-transfer', 'transfer', { prepareId: 'p_other', amountUsdc: '50000000' })
    expect(L.landed([other], mine)).toBeNull()
    expect(L.landed([other, op('own-4-transfer', 'transfer', { prepareId: 'p_mine', amountUsdc: '50000000' })], mine)?.opId).toBe('own-4-transfer')
  })

  test('an operator that does not name them yet: kind, amount and address, among those after the last one', () => {
    const is = (o: OpView, l: object = {}, to?: string) => L.landed([o], { ...mine, ...l }, to)?.opId ?? null
    expect(is(op('own-2-transfer', 'transfer', { amountUsdc: '50000000' }))).toBeNull()
    expect(is(op('own-3-transfer', 'transfer', { amountUsdc: '50000000' }))).toBe('own-3-transfer')
    expect(is(op('own-3-transfer', 'transfer', { amountUsdc: '20000000' }))).toBeNull()
    // Everything: the fee comes out of it.
    expect(is(op('own-3-transfer', 'transfer', { amountUsdc: '49120000', feeUsdc: '880000' }))).toBe('own-3-transfer')
    expect(is(op('own-3-transfer', 'transfer', { amountUsdc: '50000000', to: `0x${'5a7f'.repeat(10)}` }), {}, TO)).toBeNull()
    expect(is(op('own-3-transfer', 'transfer', { amountUsdc: '50000000', to: TO }), {}, TO.toUpperCase())).toBe('own-3-transfer')
    expect(is(op('own-3-exit', 'exit'))).toBeNull()
    // A change of strategy is a renewal that says so.
    expect(is(op('own-3-renew', 'renew', { strategyMove: true }), { kind: 'renew', amountUsdc: undefined })).toBeNull()
    expect(is(op('own-3-renew', 'renew', { strategyMove: true }), { kind: 'strategy', amountUsdc: undefined })).toBe('own-3-renew')
  })

  test("never one of Mamoru's own, nor a deposit, whatever it says", () => {
    const sale = { ...mine, kind: 'sale' as const, amountUsdc: undefined }
    expect(L.landed([op('eng-9-reduce', 'reduce', { prepareId: 'p_mine' }), op('eng-9-2-op-3-reduce', 'reduce'), op('dep-0x1-2', 'deposit')], sale)).toBeNull()
    expect(L.landed([op('own-4-reduce', 'reduce')], sale)?.opId).toBe('own-4-reduce')
  })

  test('the history was never read before it was sent: only one from about then', () => {
    const old = op('own-2-transfer', 'transfer', { updatedAt: new Date(at - 60 * MIN).toISOString() })
    expect(L.landed([old], { ...mine, after: undefined })).toBeNull()
    expect(L.landed([old, op('own-3-transfer')], { ...mine, after: undefined })?.opId).toBe('own-3-transfer')
  })
})

describe('when it can be said that it was not sent', () => {
  test('approved 4:50 after it was prepared, and the answer lost after that: not before nobody can be at it any more', async () => {
    const c = clock()
    const t0 = c.now()
    const a = account(c, () => [])
    c.to(t0 + 290_000)
    const e = await L.sendKept({ ...a, what: what(c, { preparedAt: t0 }), send: async () => (c.to(t0 + 380_000), Promise.reject(lost())), clock: c }).catch((x: unknown) => x)
    expect(e).toBeInstanceOf(L.NotSent)
    const said = t0 + 380_000 + 150_000
    // The approval ran out at 6:00, before its answer was lost: the readings until 2:30 after that say nothing.
    expect(a.reads.filter((r) => r <= said).length).toBeGreaterThan(30)
    expect(L.lostSends.get(K)[0]).toMatchObject({ gone: 'unsent' })
    expect(L.lostSends.get(K)[0]!.goneAt!).toBeGreaterThan(said)
  })

  test('lost at once: not before the approval has run out', async () => {
    const c = clock()
    const t0 = c.now()
    const a = account(c, () => [])
    await L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c }).catch(() => undefined)
    expect(L.lostSends.get(K)[0]!.goneAt! - t0).toBeGreaterThan(6 * MIN)
  })

  test('it comes after all: the line that said it was not sent goes', async () => {
    const c = clock()
    const t0 = c.now()
    const a = account(c, () => (c.now() > t0 + 9 * MIN ? [op('own-3-transfer', 'transfer', { prepareId: 'p_mine', state: 'confirmed' })] : []))
    const said: string[] = []
    const stop = L.lostSends.subscribe(() => void said.push(L.lostSends.get(K).map((l) => l.gone ?? 'checking').join() || 'nothing'))
    await expect(L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })).rejects.toBeInstanceOf(L.NotSent)
    await until(() => L.lostSends.get(K).length === 0)
    stop()
    expect(said).toEqual(['nothing', 'checking', 'unsent', 'nothing'])
  })

  test('an account that cannot be read says nothing, however long it takes', async () => {
    const c = clock()
    const mine = op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })
    const a = account(c, (n) => (n < 400 ? new Error('down') : [mine]))
    expect(await L.sendKept<unknown>({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })).toEqual(mine)
  })

  test('a history older than the one it was sent after says nothing either', async () => {
    const c = clock()
    // It was the owner's second one that was there before.
    for (const [last, gone] of [['own-1-transfer', 'unseen'], ['own-2-transfer', 'unsent']] as const) {
      const P = await page()
      const a = account(c, () => [op(last, 'transfer', { prepareId: 'p_other' })])
      await P.sendKept({ ...a, what: what(c, { after: 2 }), send: () => Promise.reject(lost()), clock: c }).catch(() => undefined)
      expect(P.lostSends.get(K)[0]).toMatchObject({ gone })
    }
  })

  test('a history that cannot be understood says nothing, and the search goes on', async () => {
    const c = clock()
    const mine = op('own-4-transfer', 'transfer', { prepareId: 'p_mine' })
    const a = account(c, (n) => (n < 4 ? [op('own-3-transfer', 'transfer', { amountUsdc: 'x' })] : [mine]))
    expect(await L.sendKept<unknown>({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })).toEqual(mine)
    expect(a.reads.length).toBe(4)
  })

  test('one that can never be understood, or is always refused, ends as not found', async () => {
    for (const says of [() => [op('own-3-transfer', 'transfer', { amountUsdc: 'x' })], () => no(404, 'NOT_FOUND')]) {
      const P = await page()
      const c = clock()
      await P.sendKept({ ...account(c, says), what: what(c), send: () => Promise.reject(lost()), clock: c }).catch(() => undefined)
      expect(P.lostSends.get(K)[0]).toMatchObject({ gone: 'unseen' })
      P.lostSends.drop('p_mine')
    }
  })

  test('a reading that began before that time and ended after it says nothing', async () => {
    const c = clock()
    const t0 = c.now()
    const a = account(c, (n) => (n === 1 ? (c.to(t0 + 20 * MIN), []) : [op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })]))
    expect(await L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })).toMatchObject({ opId: 'own-3-transfer' })
  })

  test('the history was never read before, and it does not name its approvals: nobody says that it was not sent', async () => {
    const c = clock()
    const a = account(c, () => [op('own-2-transfer', 'transfer', { updatedAt: new Date(c.now() - 60 * MIN).toISOString() })])
    const e = (await L.sendKept({ ...a, what: what(c, { after: undefined }), send: () => Promise.reject(lost()), clock: c }).catch((x: unknown) => x)) as Error
    expect(e.message).toBe('Mamoru could not find your withdrawal. Look at History before you approve it again.')
    expect(L.lostSends.get(K)[0]).toMatchObject({ gone: 'unseen' })
  })

  test('the same, with a history that names them: it is known', async () => {
    const c = clock()
    const a = account(c, () => [op('own-2-transfer', 'transfer', { prepareId: 'p_old' })])
    const e = (await L.sendKept({ ...a, what: what(c, { after: undefined }), send: () => Promise.reject(lost()), clock: c }).catch((x: unknown) => x)) as Error
    expect(e.message).toBe('Your withdrawal was not sent. Your 50.00 USDC are still in your account.')
  })
})

test('one that was taken and failed is found as what it is', async () => {
  const c = clock()
  const a = account(c, () => [op('own-3-transfer', 'transfer', { prepareId: 'p_mine', state: 'failed', code: 'OWNER_TX_REVERTS' })])
  expect(await L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })).toMatchObject({ state: 'failed' })
  expect(store.size).toBe(0)
})

describe('what was there before', () => {
  test('the history is read while the passkey is asked for', async () => {
    const c = clock()
    const a = account(c, () => [op('own-7-renew', 'renew'), op('eng-12-4-enter', 'enter'), op('own-3-transfer')])
    const ready = L.historyBefore(a.api, a.qc, K, c)
    expect(a.reads).toHaveLength(1)
    expect(await ready()).toEqual({ after: 7 })
  })
  test('an account with nothing in it is known too', async () => {
    const c = clock()
    expect(await L.historyBefore(account(c, () => []).api, new QueryClient(), K, c)()).toEqual({ after: 0 })
  })
  test('one that does not come holds nothing up, and what the page had is used', async () => {
    const c = clock()
    const a = account(c, () => new Promise<OpView[]>(() => undefined))
    expect(await L.historyBefore(a.api, a.qc, K, c)()).toEqual({})
    a.qc.setQueryData(queryKeys.ops(K), { ops: [op('own-4-exit', 'exit')] })
    expect(await L.historyBefore(a.api, a.qc, K, c)()).toEqual({ after: 4 })
  })
})

describe('the moves from Ethereum', () => {
  const route = (at: string, more: object = {}) => ({ enabled: true, route: { state: 'filled', amountUsdc: '1', outputUsdc: '1', at, ...more } }) as unknown as BridgeOutView
  const old = route('2026-12-30T10:00:00.000Z', { l1Tx: '0xold' })
  const eth = (c: Clock, says: () => BridgeOutView | Error) =>
    ({
      bridgeOutStatus: async () => {
        c.now()
        const v = says()
        if (v instanceof Error) throw v
        return v
      },
    }) as unknown as ApiClient
  const move = (c: Clock, b: object) => ({ id: 'p_mine', accountKey: K, kind: 'bridge' as const, preparedAt: c.now(), ...b })

  test('the status could not be read: the move that the page knew is not taken for this one', async () => {
    const c = clock()
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.bridgeOut(K), old)
    const was = await L.moveBefore(eth(c, () => new Error('down')), qc, K, 'bridge', c)()
    expect(was).toEqual({ before: '0xold' })
    // The old one again, as one more step of it was written down; then this one.
    const answers = [new Error('down'), old, route(new Date(c.now() + 1_000).toISOString(), { l1Tx: '0xold' }), route(new Date(c.now()).toISOString(), { l1Tx: '0xnew' })]
    const got = await L.sendKept<BridgeOutView>({ api: eth(c, () => answers.shift()!), qc, what: move(c, was), send: () => Promise.reject(lost()), clock: c })
    expect(got.route).toMatchObject({ l1Tx: '0xnew' })
  })

  test('nothing was ever read: only one later than the send counts, and nobody says that it was not sent', async () => {
    const c = clock()
    const qc = new QueryClient()
    expect(await L.moveBefore(eth(c, () => new Error('down')), qc, K, 'bridge', c)()).toEqual({})
    await expect(L.sendKept({ api: eth(c, () => old), qc, what: move(c, {}), send: () => Promise.reject(lost()), clock: c })).rejects.toThrow('Mamoru could not find it. Look at your account before you approve it again.')
    const later = route(new Date(c.now() + 5_000).toISOString(), { l1Tx: '0xnew' })
    expect(await L.sendKept<BridgeOutView>({ api: eth(c, () => later), qc, what: move(c, { id: 'p_2' }), send: () => Promise.reject(lost()), clock: c })).toBe(later)
  })

  test('there was none, and there is still none', async () => {
    const c = clock()
    const none = { enabled: true, route: null } as BridgeOutView
    await expect(L.sendKept({ api: eth(c, () => none), qc: new QueryClient(), what: move(c, { before: '' }), send: () => Promise.reject(lost()), clock: c })).rejects.toThrow('It was not sent. Nothing moved.')
  })

  test('the setup on Ethereum: what it was says whether it is this one', () => {
    const l = { kind: 'sibling' as const, at: 0 }
    const v = (state: string, l1Tx?: string) => ({ state, offered: false, ...(l1Tx ? { l1Tx } : {}) }) as never
    expect([L.moved(v('none'), { ...l, before: '' }), L.moved(v('sending'), { ...l, before: '' }), L.moved(v('failed', '0xa'), { ...l, before: 'failed:0xa' }), L.moved(v('failed', '0xb'), { ...l, before: 'failed:0xa' })]).toEqual([false, true, false, true])
    expect([L.moved(v('failed'), l), L.moved(v('done'), l)]).toEqual([false, true])
  })
})

describe('the page is lost on the way', () => {
  /** Sent by a page that never hears of it: its connection, its timers and its memory go with it. */
  const gone = (c: Clock) => {
    const a = account(c, () => [])
    void L.sendKept({ ...a, what: what(c), send: () => new Promise(() => undefined), clock: c })
  }

  test('loaded again, it knows what it sent: it waits, looks, and ends when the history has it', async () => {
    const c = clock()
    gone(c)
    const again = await page()
    expect(again.lostSends.checking(K, 'transfer')).toBe(true)
    expect(again.lostSends.checking(K, 'renew')).toBe(false)
    const a = account(c, (n) => (n < 5 ? [] : [op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })]))
    again.lookForLost(a.api, a.qc, K, c)
    await until(() => again.lostSends.get(K).length === 0)
    expect([store.size, a.reads.length]).toEqual([0, 5])
  })

  test('loaded again, and it never arrived: said as on the page that sent it', async () => {
    const c = clock()
    gone(c)
    const again = await page()
    const a = account(c, () => [])
    again.lookForLost(a.api, a.qc, K, c)
    await until(() => !!again.lostSends.get(K)[0]?.gone)
    const l = again.lostSends.get(K)[0]!
    expect(again.lostLine(l)).toBe('Your withdrawal was not sent. Your 50.00 USDC are still in your account.')
    // A third page has the same.
    expect((await page()).lostSends.get(K)).toEqual([l])
  })

  test('two tabs: the second waits too, and what one finds both have', async () => {
    const c = clock()
    const mine = op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })
    const a = account(c, (n) => (n < 3 ? [] : [mine]))
    const sending = L.sendKept<unknown>({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })
    const second = await page()
    expect(second.lostSends.checking(K, 'transfer') || store.size === 0).toBe(true)
    expect(await sending).toEqual(mine)
    expect(second.lostSends.get(K)).toEqual([])
  })

  test('the page that is sending does not call it lost meanwhile, whatever another tab thinks of it', async () => {
    const c = clock()
    let answer: (v: unknown) => void = () => undefined
    const sending = L.sendKept({ ...account(c, () => []), what: what(c), send: () => new Promise((r) => (answer = r)), clock: c })
    const second = await page()
    const a = account(c, () => new Promise(() => undefined))
    c.to(c.now() + 6_000)
    second.lookForLost(a.api, a.qc, K, c)
    await until(() => second.lostSends.get(K)[0]?.lostAt !== undefined)
    // No line says it here, and another of its kind waits all the same: its dialog may be closed by now.
    expect([L.lostSends.get(K), L.lostSends.checking(K, 'transfer')]).toEqual([[], true])
    answer('op')
    await sending
    expect([second.lostSends.get(K), L.lostSends.checking(K, 'transfer')]).toEqual([[], false])
  })

  test('where a withdrawal goes is not kept', async () => {
    const c = clock()
    void L.sendKept({ ...account(c, () => []), what: what(c), to: TO, send: () => new Promise(() => undefined), clock: c })
    expect([...store.values()].join()).not.toMatch(/5a7e5a7e/i)
  })

  test('something else in its place is nothing', async () => {
    const good = { id: 'p', accountKey: K, kind: 'transfer', at: Date.now(), preparedAt: Date.now() }
    for (const bad of ['{', '{}', 'null', JSON.stringify([null]), JSON.stringify([{ ...good, kind: 'constructor' }]), JSON.stringify([{ ...good, amountUsdc: 'x' }]), JSON.stringify([{ ...good, at: Date.now() - 8 * 24 * 60 * MIN }])]) {
      store.set('mamoru:lost-sends', bad)
      expect([bad, (await page()).lostSends.get(K)]).toEqual([bad, []])
    }
    store.set('mamoru:lost-sends', JSON.stringify([good]))
    expect((await page()).lostSends.get(K)).toHaveLength(1)
  })
})

describe('whose it is', () => {
  test('signed out with a reading on its way: nothing is written back, and nothing more is read', async () => {
    const c = clock()
    let end: (v: OpView[]) => void = () => undefined
    const a = account(c, () => new Promise<OpView[]>((r) => (end = r)))
    const sending = L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })
    await until(() => a.reads.length === 1)
    L.lostSends.forget()
    end([op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })])
    await expect(sending).rejects.toMatchObject({ code: 'SEND_UNKNOWN' })
    await new Promise((r) => setTimeout(r, 5))
    expect([a.reads.length, a.qc.getQueryData(queryKeys.ops(K))]).toEqual([1, undefined])
    // It may still be on its way: whoever signs in to this account again waits for it. How much it was is not kept.
    expect(L.lostSends.checking(K, 'transfer')).toBe(true)
    expect([...store.values()].join()).not.toContain('50000000')
    const b = account(c, () => [])
    L.goOnLooking(b.api, b.qc, [K], c)
    await until(() => !!L.lostSends.get(K)[0]?.gone)
    expect(L.lostLine(L.lostSends.get(K)[0]!)).toBe('Your withdrawal was not sent. Your money is still in your account.')
    // One that is known not to have arrived holds nothing up, and goes with the next sign-out.
    L.lostSends.forget()
    expect(store.size).toBe(0)
  })

  test('signed out before its answer was lost: kept as well, until it is known', async () => {
    const c = clock()
    let lose: (e: unknown) => void = () => undefined
    const a = account(c, () => [])
    const sending = L.sendKept({ ...a, what: what(c), send: () => new Promise((_, r) => (lose = r)), clock: c })
    L.lostSends.forget()
    lose(lost())
    await expect(sending).rejects.toMatchObject({ code: 'SEND_UNKNOWN' })
    expect([a.reads.length, L.lostSends.get(K).map((l) => [l.amountUsdc, l.gone]), L.lostSends.checking(K, 'transfer')]).toEqual([0, [[undefined, undefined]], true])
    const b = account(c, () => [op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })])
    L.goOnLooking(b.api, b.qc, [K], c)
    await until(() => store.size === 0)
    // A refusal is an answer, whoever is signed in.
    let refuse: (e: unknown) => void = () => undefined
    const next = L.sendKept({ ...a, what: what(c), send: () => new Promise((_, r) => (refuse = r)), clock: c })
    L.lostSends.forget()
    refuse(no(409, 'INSUFFICIENT_FUNDS'))
    await expect(next).rejects.toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect(store.size).toBe(0)
  })

  test('the session ended: the search ends with it, and what is looked for is kept for the next one', async () => {
    const c = clock()
    const a = account(c, (n) => (n < 3 ? [] : no(401, 'SIGNED_OUT')))
    await expect(L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c })).rejects.toMatchObject({ code: 'SEND_UNKNOWN' })
    await new Promise((r) => setTimeout(r, 5))
    expect([a.reads.length, L.lostSends.checking(K, 'transfer')]).toEqual([3, true])
    // The same person is back, and the account is read again: it goes on by itself, one search at a time.
    let end: (v: OpView[]) => void = () => undefined
    const b = account(c, () => new Promise<OpView[]>((r) => (end = r)))
    for (let i = 0; i < 3; i++) L.goOnLooking(b.api, b.qc, [K], c)
    await until(() => b.reads.length === 1)
    end([op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })])
    await until(() => store.size === 0)
    expect(b.reads.length).toBe(1)
  })

  test('another account is signed in, and then the first one again: it waits all the same, and the other sees nothing of it', async () => {
    for (const inFlight of [false, true]) {
      const c = clock()
      let lose: (e: unknown) => void = () => undefined
      const a = account(c, () => new Promise<OpView[]>(() => undefined))
      const sending = L.sendKept({ ...a, what: what(c), send: () => new Promise((_, r) => (lose = r)), clock: c }).catch(() => undefined)
      if (!inFlight) lose(lost())
      await new Promise((r) => setTimeout(r, 1))
      L.lostSends.forget()
      const other = account(c, () => [])
      L.goOnLooking(other.api, other.qc, ['acct_b'], c)
      expect([L.lostSends.get('acct_b'), L.lostSends.checking('acct_b', 'transfer'), other.reads.length]).toEqual([[], false, 0])
      if (inFlight) lose(lost())
      await sending
      L.lostSends.forget()
      const back = account(c, () => [op('own-3-transfer', 'transfer', { prepareId: 'p_mine' })])
      expect([inFlight, L.lostSends.checking(K, 'transfer')]).toEqual([inFlight, true])
      L.goOnLooking(back.api, back.qc, [K], c)
      await until(() => store.size === 0)
    }
  })

  test('two tabs with two accounts take nothing from each other but what is over, and how much it was', async () => {
    const c = clock()
    for (const accountKey of ['acct_a', 'acct_b']) void L.sendKept({ ...account(c, () => []), what: what(c, { id: accountKey, accountKey }), send: () => new Promise(() => undefined), clock: c })
    const [a, b] = [await page(), await page()]
    a.lostSends.only(['acct_a'])
    b.lostSends.only(['acct_b'])
    for (const tab of [a, b]) expect([tab.lostSends.checking('acct_a', 'transfer'), tab.lostSends.checking('acct_b', 'transfer')]).toEqual([true, true])
    expect([...store.values()].join()).not.toContain('50000000')
    a.lostSends.only(['acct_a', 'acct_b'])
    store.set('mamoru:lost-sends', JSON.stringify(a.lostSends.get('acct_a').map((l) => ({ ...l, gone: 'unsent', goneAt: c.now() }))))
    b.lostSends.only(['acct_b'])
    expect(store.size).toBe(0)
  })
})

describe('a line that says it was not sent', () => {
  const ended = async (kind: LostSend['kind']) => {
    const c = clock()
    await L.sendKept({ ...account(c, () => [op('own-2-stop', 'exit')]), what: what(c, { kind, amountUsdc: undefined, after: 2 }), send: () => Promise.reject(lost()), clock: c }).catch(() => undefined)
    return L.lostSends.get(K)[0]!
  }
  test('goes when it is closed, and when another of its kind is approved', async () => {
    const l = await ended('activate')
    L.lostSends.drop(l.id)
    expect(L.lostSends.get(K)).toEqual([])
    const c = clock()
    await ended('activate')
    await L.sendKept({ ...account(c, () => []), what: what(c, { id: 'p_next', kind: 'activate' }), send: async () => 'op', clock: c })
    expect(L.lostSends.get(K)).toEqual([])
  })
  test('goes from Home after a day: what it says of the account was so then', async () => {
    const l = { ...(await ended('exit')), goneAt: 0 }
    const day = 24 * 60 * MIN
    expect([L.onHome(l, [], day - 1), L.onHome(l, [], day), L.onHome(l, [l.id], 1)]).toEqual([true, false, false])
    // One that is looked for is said for as long as it is, and only once its answer is known to be lost.
    expect([L.onHome({ ...l, gone: undefined, goneAt: undefined, lostAt: 0 }, [], 3 * day), L.onHome({ ...l, gone: undefined, lostAt: undefined }, [], 1)]).toEqual([true, false])
  })
  test('goes when another start worked, from here or from another device', async () => {
    const l = await ended('activate')
    const at = new Date(l.goneAt! + 1_000).toISOString()
    expect(L.overtaken([op('own-3-activate', 'activate', { prepareId: 'p_next', updatedAt: at })], l)).toBe(true)
    for (const o of [op('own-2-activate', 'activate', { updatedAt: at }), op('own-3-activate', 'activate', { updatedAt: at, state: 'failed' }), op('own-3-renew', 'renew', { updatedAt: at })]) expect(L.overtaken([o], l)).toBe(false)
  })
})

test('the words: what is checked or what did not happen, and never how it works', () => {
  const C = L.lostCopy
  const kinds = Object.keys(C.checking) as (keyof typeof C.checking)[]
  const said = [...Object.values(C.checking), ...kinds.flatMap((k) => [C.gone[k]('50000000'), C.unseen(k)]), C.gone.transfer(), C.checkingMove, C.goneMove, C.unseenMove, C.busy]
  for (const s of said) expect(s).not.toMatch(/network|on-chain|chain|confirmation|operator|transaction|try again/i)
  expect(L.lostLine({ kind: 'sibling' })).toBe('Mamoru is checking your last approval.')
  expect(C.gone.transfer('50000000')).toBe('Your withdrawal was not sent. Your 50.00 USDC are still in your account.')
  expect(C.gone.transfer()).toBe('Your withdrawal was not sent. Your money is still in your account.')
  expect(C.meta({ at: new Date(2027, 0, 1, 14, 5).getTime(), amountUsdc: '50000000' })).toBe('50.00 USDC · 14:05')
  expect(C.meta({ at: new Date(2027, 0, 1, 14, 5).getTime() })).toBe('14:05')
})

test('a browser that keeps nothing: the page that sent it still knows', async () => {
  const off = () => {
    throw new Error('denied')
  }
  const was = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: off, setItem: off, removeItem: off } })
  const c = clock()
  const a = account(c, () => [])
  await L.sendKept({ ...a, what: what(c), send: () => Promise.reject(lost()), clock: c }).catch(() => undefined)
  expect(L.lostSends.get(K)[0]).toMatchObject({ gone: 'unsent' })
  L.lostSends.forget()
  expect(L.lostSends.get(K)).toEqual([])
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: was })
})
