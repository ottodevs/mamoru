import { afterAll, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { ApprovalAnswer, BridgeOutView, OpView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import type { LostSend } from '../../src/web/lib/lost-answer.ts'

// otto/mamoru#680: a signed action whose answer was lost. What came of it is asked by its own id, never guessed.
type Lib = typeof import('../../src/web/lib/lost-answer.ts')
/** What the browser keeps: shared by its tabs, and still there when a page is loaded again. */
const store = new Map<string, string>()
const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k), key: (i: number) => [...store.keys()][i] ?? null, get length() { return store.size } }
/** Its locks: one holder for each name, and a page that is lost leaves its own. */
const locked = new Map<string, { tab: string }>()
let tab = 'first'
const locks = {
  request: async (name: string, _o: unknown, run: (l: unknown) => unknown) => {
    const mine = { tab }
    await Promise.resolve()
    if (locked.has(name)) return run(null)
    locked.set(name, mine)
    await run({ name })
    if (locked.get(name) === mine) locked.delete(name)
  },
  query: async () => ({ held: [...locked.keys()].map((name) => ({ name })) }),
}
const lose = (t: string) => [...locked].forEach(([k, l]) => l.tab === t && locked.delete(k))
const was = [Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), Object.getOwnPropertyDescriptor(navigator, 'locks')] as const
const has = (v: unknown, l: unknown) => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: v })
  Object.defineProperty(navigator, 'locks', { configurable: true, value: l })
}
afterAll(() => {
  if (was[0]) Object.defineProperty(globalThis, 'localStorage', was[0])
  else delete (globalThis as { localStorage?: unknown }).localStorage
  if (was[1]) Object.defineProperty(navigator, 'locks', was[1])
  else delete (navigator as { locks?: unknown }).locks
})
let pages = 0
/** Another page of the same browser: the module as it starts. */
const page = async (): Promise<Lib> => (await import(`../../src/web/lib/lost-answer.ts?page=${++pages}`)) as Lib

const MIN = 60_000
const K = 'acct_5a7e'
const idAt = (n: number) => (1_800_000_000_000 + n).toString(16).padStart(12, '0') + '5a7e'.repeat(8)
const ID = idAt(1)
const lost = () => new ApiRequestError(504, { error: 'x', code: 'SEND_UNKNOWN' })
const no = (status: number, code?: string) => new ApiRequestError(status, code ? { error: `said ${code}`, code } : null)
const op = (opId: string, kind: OpView['kind'] = 'transfer', more: Partial<OpView> = {}): OpView => ({ opId, kind, state: 'submitted', updatedAt: new Date().toISOString(), prepareId: ID, ...more })
const sent = (o: OpView = op('own-3-transfer')): ApprovalAnswer => ({ state: 'sent', prepareId: o.prepareId!, op: o })
const NEVER: ApprovalAnswer = { state: 'never' }
const HAND: ApprovalAnswer = { state: 'in-hand' }

const turn = () => new Promise((r) => setTimeout(r, 0))
/** A clock that only moves when something waits. It starts at the real time, as what is kept has an age. */
const clock = () => {
  let at = Date.now()
  return { now: () => at, wait: async (ms: number): Promise<void> => void (await turn(), (at += ms)), to: (t: number): void => void (at = t) }
}
type Clock = ReturnType<typeof clock>
/** An account whose approvals are answered by `says`, when each was asked about, and what else was read. */
function account(c: Clock, says: (asked: number) => unknown, ops: OpView[] = []) {
  const asked: number[] = []
  const ids: string[] = []
  let reads = 0
  const api = {
    approval: async (_k: string, id: string) => {
      asked.push(c.now())
      ids.push(id)
      const v = await says(asked.length)
      if (v instanceof Error) throw v
      return v
    },
    ops: async () => (reads++, { ops }),
  } as unknown as ApiClient
  return { api, asked, ids, reads: () => reads, qc: new QueryClient() }
}
type Over = Partial<Parameters<Lib['approveOnce']>[0]> & { more?: Partial<LostSend>; c: Clock; a: ReturnType<typeof account> }
/** An approval of 50.00 USDC out, whose answer never comes unless `send` says otherwise. */
const approve = (L: Lib, { c, a, more, ...over }: Over): Promise<unknown> =>
  L.approveOnce<unknown, unknown>({ api: a.api, qc: a.qc, what: { id: ID, accountKey: K, kind: 'transfer', amountUsdc: '50000000', ...more }, sign: async () => 'signed', send: () => Promise.reject(lost()), clock: c, ...over })
const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }) as never, (e: unknown) => e as Error)
const until = async (done: () => boolean) => {
  for (let i = 0; i < 5_000 && !done(); i++) await turn()
  expect(done()).toBe(true)
}
const kept = () => [...store.values()].map((v) => JSON.parse(v) as LostSend)
const waits = (asked: number[]) => asked.slice(1).map((t, i) => (t - asked[i]!) / 1_000)

let L: Lib
beforeEach(async () => {
  store.clear()
  locked.clear()
  tab = 'first'
  has(storage, locks)
  L = await page()
})

describe('an approval is sent once', () => {
  test('the passkey is asked for at once, inside the tap, with the approval already written down', () => {
    const c = clock()
    let seen: unknown
    void approve(L, { c, a: account(c, () => HAND), sign: () => ((seen = kept()), new Promise(() => undefined)) })
    // Nothing was waited for.
    expect(seen).toEqual([{ id: ID, accountKey: K, kind: 'transfer', amountUsdc: '50000000', at: c.now(), state: 'asked' }])
  })

  test('an answer is the answer, and a refusal is a refusal: nobody is asked, and nothing is kept', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    const states: unknown[] = []
    expect(await approve(L, { c, a, sign: async () => (c.to(c.now() + 9_000), 'mine'), send: async (x) => (states.push(x, kept()[0]!.state, kept()[0]!.at === c.now(), locked.size), 'op') })).toBe('op')
    expect(states).toEqual(['mine', 'sent', true, 1])
    const e = no(409, 'INSUFFICIENT_FUNDS')
    expect(await caught(approve(L, { c, a, send: () => Promise.reject(e) }))).toBe(e)
    await turn()
    expect([a.asked.length, store.size, locked.size]).toEqual([0, 0, 0])
  })

  test('the prompt is closed, by the owner or by the screen that asked: nothing is sent, and nothing is kept', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    let out = 0
    const send = async () => out++
    const closed = new DOMException('closed', 'NotAllowedError')
    expect(await caught(approve(L, { c, a, send, sign: () => Promise.reject(closed) }))).toBe(closed)
    // Closed under it, whether the passkey answered or not.
    for (const answers of [true, false]) {
      const screen = new AbortController()
      const sign = (s: AbortSignal) => new Promise<string>((yes, gone) => (s.addEventListener('abort', () => (answers ? yes('late') : gone(s.reason)))))
      const e = caught(approve(L, { c, a, send, sign, signal: screen.signal }))
      screen.abort()
      expect((await e).name).toBe('AbortError')
    }
    expect([out, store.size]).toEqual([0, 0])
  })

  test('only an unknown send is a lost answer', () => {
    expect(L.answerLost(lost())).toBe(true)
    for (const e of [new TypeError('Failed to fetch'), no(503, 'OPERATOR_UNAVAILABLE'), no(504, 'GUARDIAN_UNKNOWN'), null]) expect(L.answerLost(e)).toBe(false)
  })
})

describe('its answer is lost', () => {
  test('it is asked about at once, by its id, and what it became is the answer', async () => {
    const c = clock()
    const mine = op('own-3-transfer')
    const old = op('own-2-transfer', 'transfer', { prepareId: idAt(0) })
    const a = account(c, () => sent(mine), [old])
    let out = 0
    let said = 0
    const t = c.now()
    expect(await approve(L, { c, a, send: () => (out++, Promise.reject(lost())), onLost: () => void (said++, expect(L.lostSends.get(K)).toMatchObject([{ state: 'lost' }])) })).toEqual(mine)
    expect([out, said, a.asked, a.ids, store.size]).toEqual([1, 1, [t], [ID], 0])
    // The app has it in its history before the line goes, beside what was there.
    expect(a.qc.getQueryData<unknown>(queryKeys.ops(K))).toEqual({ ops: [old, mine] })
  })

  test('the operation that the page had is replaced, and its history is not read for it', async () => {
    const c = clock()
    const a = account(c, () => sent(op('own-3-transfer', 'transfer', { state: 'failed', code: 'OWNER_TX_REVERTS' })))
    a.qc.setQueryData(queryKeys.ops(K), { ops: [op('own-3-transfer')] })
    expect(await approve(L, { c, a })).toMatchObject({ state: 'failed' })
    expect([a.reads(), a.qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops.map((o) => o.state)]).toEqual([0, ['failed']])
  })

  test('the history cannot be read yet: it is looked for until it is there', async () => {
    const c = clock()
    const a = account(c, () => sent())
    let down = true
    ;(a.api as { ops: unknown }).ops = async () => (down ? ((down = false), Promise.reject(new TypeError('down'))) : { ops: [] })
    await approve(L, { c, a })
    expect([a.asked.length, a.qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops.length]).toEqual([2, 1])
  })

  test('it is being worked on: it goes on for as long as that is said', async () => {
    const c = clock()
    const a = account(c, (n) => (n < 200 ? HAND : sent()))
    const t = c.now()
    expect(await approve(L, { c, a })).toMatchObject({ opId: 'own-3-transfer' })
    expect(waits(a.asked).slice(0, 5)).toEqual([1, 2, 4, 4, 4])
    expect(c.now() - t).toBeGreaterThan(10 * MIN)
  })

  test('it was never sent: said at once, as it is the operator who knows it', async () => {
    const c = clock()
    const a = account(c, () => NEVER)
    const t = c.now()
    const e = await caught(approve(L, { c, a }))
    expect([e instanceof L.SearchOver, e.message, c.now() - t]).toEqual([true, 'Your withdrawal of 50.00 USDC was not sent.', 0])
    expect(L.lostSends.get(K)).toMatchObject([{ state: 'never', overAt: t }])
    expect(L.lostSends.open(K, 'transfer')).toBeUndefined()
  })

  test('nobody answers: nothing is said, however long it takes', async () => {
    const aways = [no(503, 'OPERATOR_UNAVAILABLE'), no(502), no(429, 'APPROVAL_RATE_LIMIT'), new TypeError('Failed to fetch'), new DOMException('The operation timed out.', 'TimeoutError')]
    const c = clock()
    const a = account(c, (n) => (n < 200 ? aways[n % 5] : sent()))
    const t = c.now()
    expect(await approve(L, { c, a })).toMatchObject({ opId: 'own-3-transfer' })
    expect(waits(a.asked).slice(0, 7)).toEqual([1, 2, 4, 8, 16, 30, 30])
    expect(c.now() - t).toBeGreaterThan(90 * MIN)
  })

  const CANNOT: [string, unknown][] = [
    ['an operator from before the question', no(502, 'APPROVAL_NOT_CHECKED')],
    ['an app that is newer than the Worker', no(404)],
    ['"never" with something else', { ...NEVER, code: 'X' }],
    ['a 200 with something else', { ok: true }],
    ['nothing', null],
    ['half an answer', new SyntaxError('Unexpected end of JSON input')],
    ['what became of another approval', sent(op('own-3-transfer', 'transfer', { prepareId: idAt(9) }))],
  ]
  for (const [what, says] of CANNOT)
    test(`${what}: it could not be checked, and nobody says that it was not sent`, async () => {
      const c = clock()
      const a = account(c, () => says)
      const t = c.now()
      const e = await caught(approve(L, { c, a }))
      expect(e.message).toBe('Mamoru could not check your withdrawal. Look at History before you approve it again.')
      expect(L.lostSends.get(K)).toMatchObject([{ state: 'unchecked' }])
      // Not before whoever sent it stopped waiting: the history had the time to show it.
      expect(a.asked.at(-1)! - t).toBeGreaterThanOrEqual(3 * MIN)
      expect(a.asked.at(-2)! - t).toBeLessThan(3 * MIN)
    })

  test('a move from Ethereum: what its notice shows is read again before the line goes', async () => {
    const c = clock()
    const view = { enabled: true, route: { state: 'deposited' } } as BridgeOutView
    const a = account(c, () => ({ state: 'sent', prepareId: ID, move: { kind: 'bridge-out', state: 'deposited' } }))
    let reads = 0
    ;(a.api as { bridgeOutStatus: unknown }).bridgeOutStatus = async () => (++reads === 1 ? Promise.reject(new TypeError('down')) : (expect(L.lostSends.checking(K, 'bridge')).toBe(true), view))
    expect(await approve(L, { c, a, more: { kind: 'bridge', amountUsdc: undefined } })).toEqual(view)
    expect([reads, a.asked.length, a.qc.getQueryData<unknown>(queryKeys.bridgeOut(K)), store.size]).toEqual([2, 2, view, 0])
  })

  test('someone wants to know now: it is asked now', async () => {
    const c = { ...clock(), wait: () => new Promise<void>(() => undefined) }
    const a = account(c, (n) => (n < 2 ? HAND : sent()))
    const answer = approve(L, { c, a })
    await until(() => a.asked.length === 1)
    await turn()
    L.askNow()
    expect(await answer).toMatchObject({ opId: 'own-3-transfer' })
  })
})

describe('another tab', () => {
  test('is at the same thing: no prompt opens, and it says where', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    let close: (e: unknown) => void = () => undefined
    const first = caught(approve(L, { c, a, sign: () => new Promise((_, r) => (close = r)) }))
    const second = await page()
    tab = 'second'
    let prompts = 0
    const again = () => caught(approve(second, { c, a, more: { id: idAt(2) }, sign: async () => prompts++ }))
    expect((await again()).message).toBe('Finish it in the other tab.')
    // It asks for nothing that left, so nothing waits for it but the same thing.
    expect([second.lostSends.checking(K, 'transfer'), second.lostSends.open(K, 'renew')]).toEqual([false, undefined])
    close(new DOMException('closed', 'NotAllowedError'))
    await first
    await turn()
    expect([prompts, await caught(approve(second, { c, a, more: { id: idAt(2) }, sign: async () => prompts++, send: async () => 'op' }))]).toEqual([0, { answered: 'op' }] as never)
  })

  test('sent it, and nobody knows yet: no prompt opens, and it says what it waits for', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    void approve(L, { c, a, send: () => new Promise(() => undefined) })
    await turn()
    const second = await page()
    expect((await caught(approve(second, { c, a, more: { id: idAt(2) }, sign: () => { throw new Error('asked') } }))).message).toBe('Mamoru is checking your withdrawal.')
    // Another thing is free, and so is another account.
    for (const more of [{ kind: 'exit' as const }, { accountKey: 'acct_b' }]) expect(await approve(second, { c, a, more: { id: idAt(3), ...more }, send: async () => 'op' })).toBe('op')
  })

  test('tapped at the same moment, before either knew: one prompt closes, and nothing is sent from there', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    let out = 0
    const over = { c, a, send: async () => ++out }
    // Its prompt is only closed by the tab that cannot have it.
    const open = (s: AbortSignal) => new Promise<string>((_, gone) => s.addEventListener('abort', () => gone(new DOMException('gone', 'AbortError'))))
    const second = await page()
    const first = approve(L, { ...over, sign: () => new Promise((yes) => setTimeout(() => yes('signed'), 20)) })
    // What the other tab wrote is not here yet.
    const there = [...store]
    store.clear()
    tab = 'second'
    const other = caught(approve(second, { ...over, sign: open, more: { id: idAt(2) } }))
    for (const [k, v] of there) store.set(k, v)
    expect((await other).message).toBe('Finish it in the other tab.')
    expect(await first).toBe(1)
    // The same when its passkey answered before the lock did.
    lose('first')
    locked.set(`mamoru:send:${K}:transfer`, { tab: 'first' })
    expect((await caught(approve(second, over))).message).toBe('Finish it in the other tab.')
    expect([out, store.size]).toEqual([1, 0])
  })

  test('two approvals written at the same moment: neither goes over the other', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    const second = await page()
    for (const [P, id, kind] of [[L, idAt(1), 'transfer'], [second, idAt(2), 'renew']] as const) void approve(P, { c, a, more: { id, kind }, send: () => new Promise(() => undefined) })
    await turn()
    expect(kept().map((l) => [l.id, l.state])).toEqual([[idAt(1), 'sent'], [idAt(2), 'sent']])
  })

  test('a browser without locks: what is kept says it', async () => {
    for (const none of [undefined, { request: () => Promise.reject(new DOMException('no', 'SecurityError')), query: () => Promise.reject(new DOMException('no', 'SecurityError')) }]) {
      has(storage, none)
      const c = clock()
      const P = await page()
      expect(await approve(P, { c, a: account(c, () => HAND), send: async () => 'op' })).toBe('op')
      void approve(P, { c, a: account(c, () => HAND), send: () => new Promise(() => undefined) })
      await turn()
      const second = await page()
      expect((await caught(approve(second, { c, a: account(c, () => HAND), more: { id: idAt(2) } }))).message).toBe('Mamoru is checking your withdrawal.')
      // Nobody can say whether its page is there: after five seconds it is asked about.
      const b = account(c, () => sent())
      const t = c.now()
      second.goOnLooking(b.api, b.qc, [K], c)
      await until(() => store.size === 0)
      expect(b.asked[0]! - t).toBeGreaterThanOrEqual(5_000)
    }
  })
})

describe('the page is lost on the way', () => {
  test('loaded again, it knows what it sent: it waits, asks, and ends when it is known', async () => {
    const c = clock()
    void approve(L, { c, a: account(c, () => HAND), send: () => new Promise(() => undefined) })
    await turn()
    const again = await page()
    expect([again.lostSends.checking(K, 'transfer'), again.lostSends.checking(K, 'renew')]).toEqual([true, false])
    const a = account(c, (n) => (n < 3 ? HAND : sent()))
    again.goOnLooking(a.api, a.qc, [K], c)
    // Its page is still there, and may have its answer any moment.
    for (let i = 0; i < 20; i++) await turn()
    expect([a.asked.length, again.lostSends.get(K)[0]!.state]).toEqual([0, 'sent'])
    lose('first')
    await until(() => store.size === 0)
    expect([a.asked.length, a.qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops.length]).toEqual([3, 1])
  })

  test('with its prompt open: nothing left, so nobody is asked and nothing is said', async () => {
    const c = clock()
    void approve(L, { c, a: account(c, () => HAND), sign: () => new Promise(() => undefined) })
    const again = await page()
    const a = account(c, () => NEVER)
    again.goOnLooking(a.api, a.qc, [K], c)
    for (let i = 0; i < 20; i++) await turn()
    expect(store.size).toBe(1)
    lose('first')
    await until(() => store.size === 0)
    expect(a.asked.length).toBe(0)
  })

  test('a page that sleeps with its lock: asked about once it cannot be waiting any more', async () => {
    const c = clock()
    void approve(L, { c, a: account(c, () => HAND), send: () => new Promise(() => undefined) })
    await turn()
    const t = c.now()
    const again = await page()
    const a = account(c, () => NEVER)
    again.goOnLooking(a.api, a.qc, [K], c)
    await until(() => again.lostSends.get(K)[0]?.state === 'never')
    expect([a.asked.length, a.asked[0]! - t >= 3 * MIN, locked.size]).toEqual([1, true, 1])
    // A third page has the same, and asks nobody.
    const third = await page()
    third.goOnLooking(a.api, a.qc, [K], c)
    await turn()
    expect([a.asked.length, third.lostLine(third.lostSends.get(K)[0]!)]).toEqual([1, 'Your withdrawal of 50.00 USDC was not sent.'])
  })

  test('the one that waited comes back after an hour: what is stored settles it', async () => {
    for (const state of ['never', 'unchecked'] as const) {
      const c = clock()
      let asleep: () => void = () => undefined
      const a = account(c, () => (a.asked.length === 1 ? HAND : new Error('asked again')))
      const waiting = caught(approve(L, { c: { ...c, wait: () => new Promise<void>((r) => (asleep = r)) }, a }))
      await until(() => a.asked.length === 1)
      await turn()
      const other = await page()
      other.goOnLooking(a.api, a.qc, [], c)
      store.set(`mamoru:lost:${ID}`, JSON.stringify({ ...kept()[0]!, state, overAt: c.now() }))
      c.to(c.now() + 60 * MIN)
      asleep()
      expect([await waiting instanceof L.SearchOver, a.asked.length]).toEqual([true, 1])
      L.lostSends.drop(ID)
    }
  })

  test('another tab has the answer first: this one still gets what it became, and reads the account again', async () => {
    const c = clock()
    const a = account(c, (n) => (n < 3 ? HAND : sent()))
    const second = await page()
    const answer = approve(L, { c, a })
    await turn()
    const b = account(c, () => HAND)
    b.qc.setQueryData(queryKeys.ops(K), { ops: [] })
    second.goOnLooking(b.api, b.qc, [K], c)
    L.lostSends.drop(ID)
    expect(await answer).toMatchObject({ opId: 'own-3-transfer' })
    await until(() => b.qc.getQueryState(queryKeys.ops(K))!.isInvalidated)
    expect([b.asked.length, store.size]).toEqual([0, 0])
  })

  test('closed by the owner while this page slept: it is not written back', async () => {
    const c = clock()
    const a = account(c, (n) => (n === 1 ? HAND : (store.clear(), NEVER)))
    expect((await caught(approve(L, { c, a }))).message).toBe('Your withdrawal of 50.00 USDC was not sent.')
    expect(store.size).toBe(0)
  })

  test('something else in its place is nothing, and it goes', async () => {
    const good = { id: 'p', accountKey: K, kind: 'transfer', at: Date.now(), state: 'lost' }
    const a = account(clock(), () => HAND)
    for (const bad of ['', '{', '{}', 'null', '[]', JSON.stringify({ ...good, kind: 'constructor' }), JSON.stringify({ ...good, state: 'sending' }), JSON.stringify({ ...good, amountUsdc: 'x' }), JSON.stringify({ ...good, accountKey: 7 }), JSON.stringify({ ...good, id: 'q' }), JSON.stringify({ ...good, overAt: 'x' })]) {
      store.set('mamoru:lost:p', bad)
      const P = await page()
      expect([bad, P.lostSends.get(K)]).toEqual([bad, []])
      P.goOnLooking(a.api, a.qc, [K])
      expect([bad, store.size]).toEqual([bad, 0])
    }
    store.set('mamoru:lost:p', JSON.stringify(good))
    expect((await page()).lostSends.get(K)).toHaveLength(1)
  })

  test('it is kept for seven days, also in a page that stays open', () => {
    store.set('mamoru:lost:p', JSON.stringify({ id: 'p', accountKey: K, kind: 'transfer', at: Date.now(), state: 'lost' }))
    expect(L.lostSends.checking(K, 'transfer')).toBe(true)
    const day = 24 * 60 * MIN
    setSystemTime(Date.now() + 7 * day - MIN)
    expect(L.lostSends.get(K)).toHaveLength(1)
    setSystemTime(Date.now() + 2 * MIN)
    expect([L.lostSends.get(K), L.lostSends.checking(K, 'transfer')]).toEqual([[], false])
    setSystemTime()
  })
})

describe('whose it is', () => {
  test('signed out with a question on its way: nothing is written back, and nobody is asked again', async () => {
    const c = clock()
    let end: (v: unknown) => void = () => undefined
    const a = account(c, () => new Promise((r) => (end = r)))
    const waiting = caught(approve(L, { c, a }))
    await until(() => a.asked.length === 1)
    L.lostSends.forget()
    end(sent())
    expect(await waiting).toMatchObject({ code: 'SEND_UNKNOWN' })
    for (let i = 0; i < 5; i++) await turn()
    expect([a.asked.length, a.qc.getQueryData(queryKeys.ops(K)), locked.size]).toEqual([1, undefined, 0])
    // It may still be on its way: whoever signs in to this account again waits for it. How much it was is not kept.
    expect([L.lostSends.checking(K, 'transfer'), kept()[0]!.amountUsdc]).toEqual([true, undefined])
    const b = account(c, () => NEVER)
    L.goOnLooking(b.api, b.qc, [K], c)
    await until(() => L.lostSends.get(K)[0]?.state === 'never')
    expect(L.lostLine(L.lostSends.get(K)[0]!)).toBe('Your withdrawal was not sent.')
    // One that is over holds nothing up, and goes with the next sign-out.
    L.lostSends.forget()
    expect(store.size).toBe(0)
  })

  test('signed out while what it became is read: nothing of the account is left in the app', async () => {
    for (const [kind, says, read] of [['transfer', sent(), 'ops'], ['bridge', { state: 'sent', prepareId: ID, move: { kind: 'bridge-out', state: 'deposited' } }, 'bridgeOutStatus']] as const) {
      const c = clock()
      const a = account(c, () => says)
      let end: ((v: unknown) => void) | undefined
      ;(a.api as unknown as Record<string, unknown>)[read] = () => new Promise((r) => (end = r))
      const waiting = caught(approve(L, { c, a, more: { kind } }))
      await until(() => !!end)
      L.lostSends.forget()
      a.qc.clear()
      end!({ ops: [] })
      expect(await waiting).toMatchObject({ code: 'SEND_UNKNOWN' })
      expect([kind, a.qc.getQueryCache().getAll().filter((q) => q.state.data).length, L.lostSends.checking(K, kind)]).toEqual([kind, 0, true])
      L.lostSends.drop(ID)
    }
  })

  test('signed out before its answer was lost: kept as well, until it is known', async () => {
    const c = clock()
    let fail: (e: unknown) => void = () => undefined
    const a = account(c, () => HAND)
    const send = () => new Promise((_, r) => (fail = r))
    const waiting = caught(approve(L, { c, a, send }))
    await turn()
    L.lostSends.forget()
    fail(lost())
    expect(await waiting).toMatchObject({ code: 'SEND_UNKNOWN' })
    expect([a.asked.length, L.lostSends.get(K).map((l) => [l.amountUsdc, l.state])]).toEqual([0, [[undefined, 'lost']]])
    const b = account(c, () => sent())
    L.goOnLooking(b.api, b.qc, [K], c)
    await until(() => store.size === 0)
    // A refusal is an answer, whoever is signed in.
    const next = caught(approve(L, { c, a, send }))
    await turn()
    L.lostSends.forget()
    fail(no(409, 'INSUFFICIENT_FUNDS'))
    expect(await next).toMatchObject({ code: 'INSUFFICIENT_FUNDS' })
    expect(store.size).toBe(0)
  })

  test('signed out with the prompt open: what the passkey answers after it is not sent', async () => {
    const c = clock()
    let answer: (v: string) => void = () => undefined
    let out = 0
    const waiting = caught(approve(L, { c, a: account(c, () => HAND), sign: () => new Promise((r) => (answer = r)), send: async () => out++ }))
    await turn()
    L.lostSends.forget()
    answer('late')
    expect((await waiting).name).toBe('AbortError')
    expect([out, store.size]).toEqual([0, 0])
  })

  test('the session ended: nobody is asked any more, and the next one goes on, one question at a time', async () => {
    const c = clock()
    const a = account(c, (n) => (n < 3 ? HAND : no(401, 'SIGNED_OUT')))
    expect(await caught(approve(L, { c, a }))).toMatchObject({ code: 'SEND_UNKNOWN' })
    for (let i = 0; i < 5; i++) await turn()
    expect([a.asked.length, L.lostSends.checking(K, 'transfer')]).toEqual([3, true])
    let end: (v: unknown) => void = () => undefined
    const b = account(c, () => new Promise((r) => (end = r)))
    for (let i = 0; i < 3; i++) L.goOnLooking(b.api, b.qc, [K], c)
    await until(() => b.asked.length === 1)
    end(sent())
    await until(() => store.size === 0)
    expect(b.asked.length).toBe(1)
  })

  test('another account is signed in, and then the first one again: it waits all the same, and the other sees nothing of it', async () => {
    const c = clock()
    for (const inFlight of [false, true]) {
      let fail: (e: unknown) => void = () => undefined
      const waiting = caught(approve(L, { c, a: account(c, () => new Promise(() => undefined)), send: () => new Promise((_, r) => (fail = r)) }))
      await turn()
      if (!inFlight) fail(lost())
      await turn()
      L.lostSends.forget()
      const other = account(c, () => HAND)
      L.goOnLooking(other.api, other.qc, ['acct_b'], c)
      expect([L.lostSends.get('acct_b'), L.lostSends.checking('acct_b', 'transfer'), other.asked.length]).toEqual([[], false, 0])
      if (inFlight) fail(lost()), await waiting
      L.lostSends.forget()
      expect([inFlight, L.lostSends.checking(K, 'transfer')]).toEqual([inFlight, true])
      const back = account(c, () => sent())
      L.goOnLooking(back.api, back.qc, [K], c)
      await until(() => store.size === 0)
    }
  })

  test('two tabs with two accounts take nothing from each other but what is over, and how much it was', async () => {
    const c = clock()
    for (const [i, accountKey] of ['acct_a', 'acct_b'].entries()) void approve(L, { c, a: account(c, () => HAND), more: { id: idAt(i), accountKey }, send: () => new Promise(() => undefined) })
    await turn()
    const [a, b] = [await page(), await page()]
    const q = account(c, () => HAND)
    a.goOnLooking(q.api, q.qc, ['acct_a'], c)
    b.goOnLooking(q.api, q.qc, ['acct_b'], c)
    for (const t of [a, b]) expect([t.lostSends.checking('acct_a', 'transfer'), t.lostSends.checking('acct_b', 'transfer')]).toEqual([true, true])
    expect(kept().map((l) => l.amountUsdc)).toEqual([undefined, undefined])
    store.set(`mamoru:lost:${idAt(0)}`, JSON.stringify({ ...a.lostSends.get('acct_a')[0]!, state: 'never', overAt: c.now() }))
    b.goOnLooking(q.api, q.qc, ['acct_b'], c)
    expect(kept().map((l) => l.accountKey)).toEqual(['acct_b'])
  })
})

describe('a line that says what came of it', () => {
  const over = async (kind: LostSend['kind'], says: unknown = NEVER) => {
    const c = clock()
    await caught(approve(L, { c, a: account(c, () => says), more: { kind, amountUsdc: undefined } }))
    return L.lostSends.get(K)[0]!
  }
  test('goes when it is closed, and when another of its kind is approved', async () => {
    L.lostSends.drop((await over('activate')).id)
    expect(L.lostSends.get(K)).toEqual([])
    await over('activate')
    const c = clock()
    await approve(L, { c, a: account(c, () => HAND), more: { id: idAt(2), kind: 'activate' }, send: async () => 'op' })
    expect(L.lostSends.get(K)).toEqual([])
  })
  test('goes from Home after a day: what it says of the account was so then', async () => {
    const l = { ...(await over('exit')), overAt: 0 }
    const day = 24 * 60 * MIN
    expect([L.onHome(l, [], day - 1), L.onHome(l, [], day), L.onHome(l, [l.id], 1)]).toEqual([true, false, false])
    // One that is checked is said for as long as it is, and only once its answer is known to be lost. A move has its own notice.
    const at = (state: LostSend['state'], kind: LostSend['kind'] = 'exit') => L.onHome({ ...l, kind, state, overAt: undefined }, [], 3 * day)
    expect([at('lost'), at('sent'), at('asked'), at('lost', 'bridge')]).toEqual([true, false, false, false])
  })
  test('goes when another one worked after it, from here or from another device, or when it is in the history after all', async () => {
    const l = await over('activate', no(502, 'APPROVAL_NOT_CHECKED'))
    const is = (o: OpView) => L.overtaken([o], l)
    expect([is(op('own-3-activate', 'activate', { prepareId: idAt(2) })), is(op('own-3-activate', 'activate', { state: 'failed' }))]).toEqual([true, true])
    // One from before it that only now ended, one that failed, one of another kind, one of Mamoru's own, and one that does not say when.
    for (const o of [op('own-2-activate', 'activate', { prepareId: idAt(0) }), op('own-3-activate', 'activate', { prepareId: idAt(2), state: 'failed' }), op('own-3-renew', 'renew', { prepareId: idAt(2) }), op('eng-3-activate', 'activate', { prepareId: idAt(2) }), op('own-3-activate', 'activate', { prepareId: 'f'.repeat(32) }), op('own-3-activate', 'activate', { prepareId: undefined })]) expect(is(o)).toBe(false)
    expect(L.overtaken([op('own-3-activate', 'activate', { prepareId: idAt(2) })], { ...l, state: 'lost' })).toBe(false)
    // A change of strategy is a renewal that says so.
    for (const [kind, strategyMove, gone] of [['strategy', true, true], ['strategy', undefined, false], ['renew', true, false], ['renew', undefined, true]] as const) expect(L.overtaken([op('own-3-renew', 'renew', { prepareId: idAt(2), strategyMove })], { ...l, kind })).toBe(gone)
  })
})

test('the words: what is checked or what did not happen, and never how it works', () => {
  const kinds: LostSend['kind'][] = ['transfer', 'activate', 'exit', 'renew', 'strategy', 'sale', 'return', 'bridge', 'convert', 'sibling']
  const all = (['asked', 'sent', 'lost', 'never', 'unchecked'] as const).flatMap((state) => kinds.map((kind) => [state, L.lostLine({ kind, state, amountUsdc: '50000000' })] as const))
  for (const [state, s] of all) {
    expect(s).not.toMatch(/network|chain|confirmation|operator|transaction|try again|nothing/i)
    // Only the one that is known says it.
    expect([state, /not sent|did not get/.test(s)]).toEqual([state, state === 'never'])
  }
  const of = (state: LostSend['state'], kind: LostSend['kind'], amountUsdc?: string) => L.lostLine({ state, kind, amountUsdc })
  expect([of('lost', 'activate'), of('never', 'activate'), of('unchecked', 'activate')]).toEqual(['Mamoru is checking that it started.', 'Mamoru did not get your approval to start.', 'Mamoru could not check that it started. Look at History before you approve it again.'])
  expect([of('sent', 'sibling'), of('never', 'sibling'), of('unchecked', 'sibling')]).toEqual(['Mamoru is checking your last approval.', 'It was not sent.', 'Mamoru could not check your last approval. Look at your account before you approve it again.'])
  const at = new Date(2027, 0, 1, 14, 5).getTime()
  expect([L.lostCopy.meta({ at, amountUsdc: '50000000' }), L.lostCopy.meta({ at })]).toEqual(['50.00 USDC · 14:05', '14:05'])
})

test('a browser that keeps nothing: the page that sent it still knows', async () => {
  const off = () => {
    throw new Error('denied')
  }
  has({ getItem: off, setItem: off, removeItem: off, key: off, get length() { return off() } }, locks)
  const c = clock()
  await caught(approve(L, { c, a: account(c, () => NEVER) }))
  expect(L.lostSends.get(K)).toMatchObject([{ state: 'never' }])
  L.lostSends.forget()
  expect(L.lostSends.get(K)).toEqual([])
})
