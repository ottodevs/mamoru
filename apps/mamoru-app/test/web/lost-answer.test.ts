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
const open: Lib[] = []
/** Another page of the same browser: the module as it starts. */
const page = async (): Promise<Lib> => {
  const P = (await import(`../../src/web/lib/lost-answer.ts?page=${++pages}`)) as Lib
  open.push(P)
  return P
}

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
const approve = (L: Lib, { c, a, more, ...over }: Over): Promise<unknown> => {
  const answer = L.approveOnce<unknown, unknown>({ api: a.api, qc: a.qc, what: { id: ID, accountKey: K, kind: 'transfer', amountUsdc: '50000000', ...more }, sign: async () => 'signed', send: () => Promise.reject(lost()), clock: c, ...over })
  // One that a test leaves open is closed with its page.
  answer.catch(() => undefined)
  return answer
}
const caught = (p: Promise<unknown>) => p.then((v) => ({ answered: v }) as never, (e: unknown) => e as Error)
const until = async (done: () => boolean) => {
  for (let i = 0; i < 5_000 && !done(); i++) await turn()
  expect(done()).toBe(true)
}
/** What nobody knows the end of yet, or is still said. One that was answered stays for the other tabs, and is another thing (otto/mamoru#682). */
const kept = () => [...store.values()].map((v) => JSON.parse(v) as LostSend).filter((l) => !['answered'].includes(l.state))
const waits = (asked: number[]) => asked.slice(1).map((t, i) => (t - asked[i]!) / 1_000)

let L: Lib
beforeEach(async () => {
  // The pages of the test before this one go on looking otherwise.
  for (const P of open.splice(0)) P.lostSends.forget()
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

  test('an answer is the answer: nobody is asked, and nothing is kept', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    const states: unknown[] = []
    expect(await approve(L, { c, a, sign: async () => (c.to(c.now() + 9_000), 'mine'), send: async (x) => (states.push(x, kept()[0]!.state, kept()[0]!.at === c.now(), locked.size), 'op') })).toBe('op')
    expect(states).toEqual(['mine', 'sent', true, 1])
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

  test('the page is closed or left with its prompt open: nothing is kept of it, and its passkey sends nothing', async () => {
    const on = { window: new EventTarget(), document: Object.assign(new EventTarget(), { visibilityState: 'visible' }) }
    Object.assign(globalThis, on)
    try {
      const c = clock()
      const P = await page()
      let passkey: (v: string) => void = () => undefined
      let out = 0
      const waiting = caught(approve(P, { c, a: account(c, () => HAND), sign: () => new Promise((yes) => (passkey = yes)), send: async () => out++ }))
      await turn()
      on.window.dispatchEvent(new Event('pagehide'))
      // At once: there may be no later.
      expect(store.size).toBe(0)
      passkey('late')
      expect([(await waiting).message, out]).toEqual(['That approval was closed. Approve it again.', 0])
      // One that left stays.
      void approve(P, { c, a: account(c, () => HAND), send: () => new Promise(() => undefined) })
      await until(() => kept()[0]?.state === 'sent')
      on.window.dispatchEvent(new Event('pagehide'))
      expect(kept()).toMatchObject([{ state: 'sent' }])
    } finally {
      for (const k of Object.keys(on)) delete (globalThis as Record<string, unknown>)[k]
    }
  })

  test('asked for again in this page: the newer one goes on, and the one before it is closed', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    for (const id of [idAt(2), ID]) {
      const signals: AbortSignal[] = []
      const out: string[] = []
      const first = caught(approve(L, { c, a, sign: (x) => (signals.push(x), new Promise(() => undefined)), send: async () => out.push('first') }))
      await turn()
      const second = approve(L, { c, a, more: { id }, send: async () => (out.push('second'), 'op') })
      expect([(await first).message, await second, signals[0]!.aborted, out]).toEqual(['That approval was closed. Approve it again.', 'op', true, ['second']])
      await turn()
      expect([store.size, locked.size]).toEqual([0, 0])
    }
  })
})

describe('right before it leaves', () => {
  /** What changed while the prompt was open, or while the connection was looked at. */
  const CHANGED: [string, string, (qc: QueryClient) => unknown][] = [
    ['another account is signed in', 'That approval was closed. Approve it again.', (qc) => qc.setQueryData(queryKeys.session, { accountKey: 'acct_b' })],
    ['the session ended', 'That approval was closed. Approve it again.', (qc) => qc.setQueryData(queryKeys.session, null)],
    ['it was put away by another tab', 'That approval was closed. Approve it again.', () => store.clear()],
    ['another one of its kind left', 'Mamoru is checking your withdrawal.', () => store.set(`mamoru:lost:${idAt(7)}`, JSON.stringify({ id: idAt(7), accountKey: K, kind: 'transfer', at: Date.now(), state: 'sent' }))],
  ]
  for (const [what, says, happens] of CHANGED)
    test(`${what}: nothing is sent`, async () => {
      const c = clock()
      const a = account(c, () => HAND)
      let out = 0
      const over = { c, a, send: async () => (out++, 'op') }
      const signIn = () => a.qc.setQueryData(queryKeys.session, { accountKey: K })
      signIn()
      expect((await caught(approve(L, { ...over, sign: async () => (await turn(), happens(a.qc)) }))).message).toBe(says)
      // The same when it happens later still, as the browser looks whether there is a connection.
      store.clear()
      signIn()
      const onLine = Object.getOwnPropertyDescriptor(navigator, 'onLine')
      Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
      ;(a.api as { config: unknown }).config = async () => happens(a.qc)
      try {
        expect((await caught(approve(L, over))).message).toBe(says)
        store.clear()
        signIn()
        ;(a.api as { config: unknown }).config = async () => ({})
        expect([out, await approve(L, over), out]).toEqual([0, 'op', 1])
      } finally {
        if (onLine) Object.defineProperty(navigator, 'onLine', onLine)
        else delete (navigator as { onLine?: boolean }).onLine
      }
    })

  test('with no connection nothing leaves, and it says so; any answer is a connection', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    const onLine = Object.getOwnPropertyDescriptor(navigator, 'onLine')
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false })
    let out = 0
    const with_ = (config: () => Promise<unknown>) => (((a.api as { config: unknown }).config = config), caught(approve(L, { c, a, send: async () => (out++, 'op') })))
    try {
      expect(await with_(() => Promise.reject(new TypeError('Failed to fetch')))).toMatchObject({ code: 'OFFLINE', message: 'You are offline. Try again when you are back.' })
      expect([out, store.size]).toEqual([0, 0])
      for (const config of [async () => ({}), () => Promise.reject(no(500)), () => Promise.reject(new SyntaxError('<html>'))]) expect(await with_(config)).toEqual({ answered: 'op' } as never)
    } finally {
      if (onLine) Object.defineProperty(navigator, 'onLine', onLine)
      else delete (navigator as { onLine?: boolean }).onLine
    }
  })
})

test('another tab asks for one of its kind meanwhile: the one that has the lock goes on and puts that away, and without a lock it is closed', async () => {
  const no = { request: () => Promise.reject(new DOMException('no', 'SecurityError')), query: () => Promise.reject(new DOMException('no', 'SecurityError')) }
  for (const [there, goes] of [[locks, true], [undefined, false], [no, false]] as const) {
    store.clear()
    has(storage, there)
    const P = await page()
    const c = clock()
    const a = account(c, () => HAND)
    const stray = (id: string, more: object = {}) => store.set(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey: K, kind: 'transfer', at: c.now(), state: 'asked', ...more }))
    let out = 0
    const sign = async () => {
      await turn()
      stray(idAt(7))
      // Another account's, and another kind, are not its own to put away.
      stray(idAt(8), { accountKey: 'acct_b' })
      stray(idAt(9), { kind: 'renew' })
    }
    const answer = await caught(approve(P, { c, a, sign, send: async () => (out++, expect(kept().map((l) => l.id).sort()).toEqual([ID, idAt(8), idAt(9)].sort()), 'op') }))
    expect([out, (answer as { answered?: unknown }).answered, answer.message]).toEqual(goes ? [1, 'op', undefined] : [0, undefined, 'That approval was closed. Approve it again.'] as never)
  }
})

describe('once it left, only the operator frees it', () => {
  const ANSWERS: [string, unknown, string?][] = [
    ['a refusal', no(409, 'INSUFFICIENT_FUNDS'), 'said INSUFFICIENT_FUNDS'],
    ['a 503 with a code', no(503, 'OPERATOR_BUSY'), 'said OPERATOR_BUSY'],
    ['a failure on the way', no(502, 'BRIDGE_FAILED'), 'said BRIDGE_FAILED'],
    ['a 4xx of a proxy', no(408)],
    ['Mamoru is down', no(503, 'OPERATOR_UNAVAILABLE')],
    ['an error that it did not expect', no(500, 'OPERATOR_ERROR')],
    ['a 200 of another approval', lost()],
    ['a cut connection', new TypeError('Failed to fetch')],
    ['a connection that hangs', new DOMException('The operation timed out.', 'TimeoutError')],
  ]
  for (const [what, e, words] of ANSWERS)
    test(`${what}: it is asked about, and it waits until that is known`, async () => {
      const c = clock()
      const send = () => Promise.reject(e)
      // It was sent after all.
      const free: boolean[] = []
      const a = account(c, (n) => (free.push(!L.lostSends.checking(K, 'transfer')), n < 9 ? HAND : sent()))
      expect(await approve(L, { c, a, send })).toMatchObject({ opId: 'own-3-transfer' })
      expect([a.asked.length, free.includes(true)]).toEqual([9, false])
      // It never was: what its answer had said is what is told.
      const line = `Your withdrawal of 50.00 USDC was not sent.${words ? ` S${words.slice(1)}.` : ''}`
      const over = (await caught(approve(L, { c, a: account(c, () => NEVER), send }))) as InstanceType<Lib['SearchOver']>
      expect([over instanceof L.SearchOver, over.message, over.refusal]).toEqual([true, words ?? line, words ? e : undefined] as never)
      // The screen that is open says why, and Home does not say it again.
      expect(L.lostSends.get(K).map(L.lostLine)).toEqual(words ? [] : [line])
      // One that is closed leaves it to Home, with why.
      const screen = new AbortController()
      const late = (await caught(approve(L, { c, a: account(c, () => NEVER), send: () => (screen.abort(), send()), signal: screen.signal }))) as InstanceType<Lib['SearchOver']>
      expect([late.message, late.refusal, L.lostSends.get(K).map(L.lostLine)]).toEqual([line, undefined, [line]])
      // Nobody could say: neither do its words.
      const c2 = clock()
      expect((await caught(approve(L, { c: c2, a: account(c2, () => null), send }))).message).toBe('Mamoru could not check your withdrawal. Look at History before you approve it again.')
    })

  test('why it was refused is not told while it is looked for, and is told with "not sent" whoever hears it, and when', async () => {
    const e = no(409, 'INSUFFICIENT_FUNDS')
    const send = () => Promise.reject(e)
    const line = 'Your withdrawal of 50.00 USDC was not sent. Said INSUFFICIENT_FUNDS.'
    // The page is lost while it looks: the next one has it.
    const c = clock()
    const gone = new AbortController()
    void caught(approve(L, { c: { ...c, wait: () => new Promise<void>(() => undefined) }, a: account(c, () => HAND), send, signal: gone.signal }))
    await until(() => kept()[0]?.why === 'said INSUFFICIENT_FUNDS')
    lose('first')
    const next = await page()
    expect(next.lostSends.get(K).map(next.lostLine)).toEqual(['Mamoru is checking your withdrawal.'])
    const b = account(c, () => NEVER)
    next.goOnLooking(b.api, b.qc, [K], c)
    await until(() => next.lostSends.get(K)[0]?.state === 'never')
    expect(next.lostSends.get(K).map(next.lostLine)).toEqual([line])
    // Nobody could say for a while, and then the operator does.
    store.clear()
    const P = await page()
    const t = clock()
    let known = false
    await caught(approve(P, { c: t, a: account(t, () => (known ? NEVER : null)), send }))
    expect(P.lostSends.get(K).map(P.lostLine)).toEqual(['Mamoru could not check your withdrawal. Look at History before you approve it again.'])
    known = true
    await until(() => P.lostSends.get(K)[0]?.state === 'never')
    expect(P.lostSends.get(K).map(P.lostLine)).toEqual([line])
    // The session ends while it is looked for: nobody knows, and nobody is told why.
    store.clear()
    const Q = await page()
    const s = clock()
    const ended = await caught(approve(Q, { c: s, a: account(s, (n) => (n < 3 ? HAND : no(401, 'SIGNED_OUT'))), send }))
    expect([ended instanceof Q.SearchOver, ended.message, (ended as InstanceType<Lib['SearchOver']>).refusal]).toEqual([true, 'Mamoru is checking your withdrawal.', undefined] as never)
    // What cannot be its words is none.
    for (const why of ['', 7, null, 'x'.repeat(400)]) {
      store.set(`mamoru:lost:${ID}`, JSON.stringify({ id: ID, accountKey: K, kind: 'transfer', at: Date.now(), state: 'never', overAt: Date.now(), why }))
      expect((await page()).lostSends.get(K).map(L.lostLine)).toEqual(['Your withdrawal was not sent.'])
    }
  })

  test('a refusal that is settled at once is told as one: nobody reads that it is being checked', async () => {
    const e = no(409, 'INSUFFICIENT_FUNDS')
    const slow = clock()
    for (const [answers, told] of [[() => NEVER, 0], [() => new Promise((r) => setTimeout(() => r(NEVER), 30)), 1]] as const) {
      let said = 0
      const c = { ...slow, wait: () => new Promise<void>((r) => setTimeout(r, 10)) }
      expect((await caught(approve(L, { c, a: account(slow, answers), send: () => Promise.reject(e), onLost: () => void said++ }))).message).toBe('said INSUFFICIENT_FUNDS')
      expect(said).toBe(told)
      L.lostSends.drop(ID)
    }
  })
})

test('every screen takes why from the refusal itself, and says nothing of its own where there is none', async () => {
  const src = new URL('../../src/web/', import.meta.url).pathname
  const places: string[] = []
  for await (const f of new Bun.Glob('**/*.{ts,tsx}').scan(src)) {
    const text = await Bun.file(src + f).text()
    if (f === 'lib/lost-answer.ts') continue
    // From where one asks what ended it to the end of that catch.
    for (const part of text.split(/catch \(e\) \{/).slice(1).map((x) => x.split(/\} finally|\n {4}\}\n/)[0]!)) {
      if (!part.includes('instanceof SearchOver')) continue
      places.push(f)
      expect([f, part.match(/\b(errorText|said)\(e\)/g)]).toEqual([f, null])
      expect([f, part.includes('e.refusal')]).toEqual([f, true])
    }
  }
  expect(places.sort()).toEqual(['components/one-approval.tsx', 'components/other-chain-notice.tsx', 'components/other-chain-notice.tsx', 'lib/leave-monad.ts', 'lib/one-approval.ts', 'lib/owner-flow.ts', 'lib/strategy-approve.ts'])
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
    expect([out, said, a.asked, a.ids, kept().length]).toEqual([1, 1, [t], [ID], 0])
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

  test('it was sent, and its history cannot be read: it was sent, asked once, and the history is not made up from it', async () => {
    const c = clock()
    for (const e of [new TypeError('down'), no(500)]) {
      const a = account(c, () => sent())
      ;(a.api as { ops: unknown }).ops = () => Promise.reject(e)
      expect(await approve(L, { c, a })).toMatchObject({ opId: 'own-3-transfer' })
      expect([a.asked.length, kept().length, a.qc.getQueryData(queryKeys.ops(K))]).toEqual([1, 0, undefined])
    }
    // The same for what an earlier page left: the line goes, and never says that it could not be checked.
    store.set(`mamoru:lost:${ID}`, JSON.stringify({ id: ID, accountKey: K, kind: 'transfer', at: c.now(), state: 'lost' }))
    const a = account(c, () => sent())
    ;(a.api as { ops: unknown }).ops = () => Promise.reject(no(500))
    lose('first')
    L.goOnLooking(a.api, a.qc, [K], c)
    await until(() => kept().length === 0)
    expect(a.asked.length).toBe(1)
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

  test('one answer that cannot be read does not end it: several in a row do', async () => {
    const c = clock()
    const a = account(c, (n) => (n > 60 && n % 3 ? null : n === 99 ? sent() : HAND))
    expect(await approve(L, { c, a })).toMatchObject({ opId: 'own-3-transfer' })
    // Nobody answering in between changes nothing.
    const t = clock()
    const b = account(t, (n) => (n < 60 ? HAND : n % 2 ? no(502) : null))
    expect((await caught(approve(L, { c: t, a: b }))).message).toStartWith('Mamoru could not check')
    expect(b.asked.length).toBe(64)
  })

  test('it could not be checked: it is still asked about, now and then, and what comes of it takes the place of that', async () => {
    for (const [says, state] of [[NEVER, 'never'], [sent(), undefined]] as const) {
      const c = clock()
      let known = false
      const a = account(c, () => (known ? says : null))
      await caught(approve(L, { c, a }))
      const n = a.asked.length
      // It holds nothing up, in this page or in the next one, which goes on with it.
      expect([L.lostSends.open(K, 'transfer'), L.lostSends.get(K)[0]!.state]).toEqual([undefined, 'unchecked'])
      await until(() => a.asked.length === n + 2)
      expect(waits(a.asked).slice(-2)).toEqual([60, 60])
      const b = account(c, () => null)
      const next = await page()
      next.goOnLooking(b.api, b.qc, [K], c)
      await until(() => b.asked.length === 1)
      known = true
      await until(() => L.lostSends.get(K)[0]?.state === state)
      if (!state) expect(a.qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops).toHaveLength(1)
      L.lostSends.drop(ID)
      const [asked, askedThere] = [a.asked.length, b.asked.length]
      for (let i = 0; i < 20; i++) await turn()
      expect([a.asked.length, b.asked.length - askedThere <= 1]).toEqual([asked, true])
    }
  })

  test('it is asked about every minute on the day that it ended, then once an hour while nobody has read its line, and not after that', async () => {
    const [hour, day] = [60 * MIN, 24 * 60 * MIN]
    for (const read of [false, true]) {
      const t = Date.now()
      let now = t
      const c = { now: () => now, wait: async (ms: number) => void (await turn(), setSystemTime((now += ms))) }
      const overAt = t - day + 3 * MIN
      store.set(`mamoru:lost:${ID}`, JSON.stringify({ id: ID, accountKey: K, kind: 'transfer', at: overAt - 1, state: 'unchecked', overAt }))
      const P = await page()
      const a = account(c as Clock, () => null)
      P.goOnLooking(a.api, a.qc, [K], c)
      await until(() => a.asked.length === 6)
      expect(waits([t, ...a.asked])).toEqual([60, 60, 60, 3_600, 3_600, 3_600])
      if (read) P.lostSends.seen(ID)
      const end = read ? now + day : overAt + 7 * day
      await until(() => now >= end)
      for (let i = 0; i < 20; i++) await turn()
      // No question after its line is gone, and none more often.
      expect([a.asked.at(-1)! < end, a.asked.at(-1)! >= end - hour, now < end + 2 * hour, Math.min(...waits(a.asked).slice(3))]).toEqual([true, true, true, 3_600])
      P.lostSends.forget()
      setSystemTime()
    }
  })

  test('it is asked about once a minute, whatever wakes it in between', async () => {
    let now = Date.now()
    let waiting: [number, () => void][] = []
    const c = { now: () => now, wait: (ms: number) => new Promise<void>((r) => void waiting.push([now + ms, r])), to: (t: number) => ((now = t), waiting.forEach(([at, r]) => at <= t && r()), (waiting = waiting.filter(([at]) => at > t))) }
    store.set(`mamoru:lost:${ID}`, JSON.stringify({ id: ID, accountKey: K, kind: 'transfer', at: now, state: 'unchecked', overAt: now }))
    const a = account(c as Clock, () => null)
    const t = now
    L.goOnLooking(a.api, a.qc, [K], c)
    for (let s = 1; s <= 130; s++) {
      await turn()
      L.askNow()
      await turn()
      c.to(t + s * 1_000)
    }
    await turn()
    expect(a.asked.map((x) => (x - t) / 1_000)).toEqual([60, 120])
    L.lostSends.forget()
  })

  test('it became another thing than what was approved: that is no answer', async () => {
    for (const [kind, says] of [['transfer', sent(op('own-3-exit', 'exit'))], ['transfer', { state: 'sent', prepareId: ID, move: { kind: 'bridge-out', state: 'filled' } }], ['bridge', { state: 'sent', prepareId: ID, move: { kind: 'eth-convert', state: 'done' } }], ['bridge', sent()]] as const) {
      const c = clock()
      const a = account(c, () => says)
      ;(a.api as { bridgeOutStatus: unknown }).bridgeOutStatus = async () => ({ enabled: true, route: null })
      expect([kind, (await caught(approve(L, { c, a, more: { kind } }))).message]).toEqual([kind, expect.stringContaining('could not check')])
      L.lostSends.drop(ID)
    }
  })

  test('a move that failed stays failed, whatever a newer one is at', async () => {
    const c = clock()
    for (const [kind, as, status] of [['bridge', 'bridge-out', 'bridgeOutStatus'], ['convert', 'eth-convert', 'bridgeOutStatus'], ['sibling', 'ethereum-sibling', 'ethereumSiblingStatus']] as const) {
      const newer = kind === 'sibling' ? { state: 'sending', offered: false } : { enabled: true, route: { state: 'sending' }, convert: { state: 'sending' } }
      const a = account(c, () => ({ state: 'sent', prepareId: ID, move: { kind: as, state: 'failed' } }))
      ;(a.api as unknown as Record<string, unknown>)[status] = async () => newer
      expect(await approve(L, { c, a, more: { kind } })).toBe('failed')
      // The notice shows what there is now.
      expect(a.qc.getQueryData<unknown>(kind === 'sibling' ? queryKeys.ethereumSibling(K) : queryKeys.bridgeOut(K))).toEqual(newer)
    }
  })

  test('a move from Ethereum: what its notice shows is read again before the line goes', async () => {
    const c = clock()
    const view = { enabled: true, route: { state: 'deposited' } } as BridgeOutView
    const a = account(c, () => ({ state: 'sent', prepareId: ID, move: { kind: 'bridge-out', state: 'deposited' } }))
    let reads = 0
    ;(a.api as { bridgeOutStatus: unknown }).bridgeOutStatus = async () => (reads++, expect(L.lostSends.checking(K, 'bridge')).toBe(true), view)
    expect(await approve(L, { c, a, more: { kind: 'bridge', amountUsdc: undefined } })).toBe('deposited')
    expect([reads, a.asked.length, a.qc.getQueryData<unknown>(queryKeys.bridgeOut(K)), store.size]).toEqual([1, 1, view, 0])
    // It was sent, whether that can be read now or not: what was shown stays, and is read again.
    const old = { enabled: true, route: null }
    a.qc.setQueryData<unknown>(queryKeys.bridgeOut(K), old)
    ;(a.api as { bridgeOutStatus: unknown }).bridgeOutStatus = () => Promise.reject(new TypeError('down'))
    expect(await approve(L, { c, a, more: { kind: 'bridge', amountUsdc: undefined } })).toBe('deposited')
    expect([a.asked.length, a.qc.getQueryData<unknown>(queryKeys.bridgeOut(K)), a.qc.getQueryState(queryKeys.bridgeOut(K))!.isInvalidated, store.size]).toEqual([2, old, true, 0])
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

describe('the next one of its kind, after one that could not be checked', () => {
  const keep = (more: Partial<LostSend> = {}) => store.set(`mamoru:lost:${more.id ?? ID}`, JSON.stringify({ id: ID, accountKey: K, kind: 'transfer', amountUsdc: '50000000', at: Date.now() - 10 * MIN, state: 'unchecked', overAt: Date.now() - 5 * MIN, ...more }))
  const CAME: [string, Partial<LostSend>, unknown, string][] = [
    ['a withdrawal that was sent', {}, sent(), 'Your earlier withdrawal of 50.00 USDC was sent.'],
    ['a start that was sent', { kind: 'activate', amountUsdc: undefined }, sent(op('own-3-activate', 'activate')), 'Mamoru got your earlier approval to start.'],
    ['a stop that was sent', { kind: 'exit', amountUsdc: undefined }, sent(op('own-3-exit', 'exit')), 'Mamoru got your earlier approval to stop.'],
    ['a withdrawal that did not go through', {}, sent(op('own-3-transfer', 'transfer', { state: 'failed', code: 'OWNER_TX_REVERTS' })), 'Withdrawal needs another approval'],
    ['a move from Ethereum that was sent', { kind: 'bridge', amountUsdc: undefined }, { state: 'sent', prepareId: ID, move: { kind: 'bridge-out', state: 'deposited' } }, 'Your earlier move from Ethereum was sent.'],
    ['a move from Ethereum that did not go through', { kind: 'bridge', amountUsdc: undefined }, { state: 'sent', prepareId: ID, move: { kind: 'bridge-out', state: 'failed' } }, 'Your move from Ethereum did not go through.'],
  ]
  for (const [what, more, says, line] of CAME)
    test(`${what}: it is told, and nothing is kept of it`, async () => {
      keep(more)
      const a = account(clock(), () => says)
      ;(a.api as { bridgeOutStatus: unknown }).bridgeOutStatus = async () => ({ enabled: true, route: null })
      expect([await L.beforeNext(a.api, a.qc, K, more.kind ?? 'transfer'), a.ids, kept().length]).toEqual([line, [ID], 0])
      if (!L.isMove(more.kind ?? 'transfer')) expect(a.qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops.map((o) => o.prepareId)).toEqual([ID])
    })

  test('it is being worked on: it is looked for again, and the next one waits until that is known', async () => {
    for (const closed of [undefined, true]) {
      keep({ closed })
      let says: unknown = null
      const a = account(clock(), () => says)
      // The search goes on by itself, once a minute, and is asleep.
      const c = { now: Date.now, wait: () => new Promise<void>(() => undefined) }
      const P = await page()
      P.goOnLooking(a.api, a.qc, [K], c)
      await turn()
      says = HAND
      expect(await P.beforeNext(a.api, a.qc, K, 'transfer')).toBe('Mamoru is checking your withdrawal.')
      expect([P.lostSends.checking(K, 'transfer'), P.lostSends.get(K).map((l) => P.onHome(l, []))]).toEqual([true, [true]])
      await until(() => a.asked.length >= 2)
      says = sent()
      await turn()
      P.askNow()
      await until(() => kept().length === 0)
      expect(a.qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(K))!.ops).toHaveLength(1)
    }
  })

  test('it never was sent, or still nobody can say: the next one goes on, after one question', async () => {
    for (const [says, left_] of [[NEVER, 0], [null, 1], [no(502, 'APPROVAL_NOT_CHECKED'), 1], [no(503, 'OPERATOR_UNAVAILABLE'), 1], [new TypeError('down'), 1], [no(401, 'SIGNED_OUT'), 1]] as const) {
      store.clear()
      keep()
      const a = account(clock(), () => says)
      expect([await L.beforeNext(a.api, a.qc, K, 'transfer'), a.asked.length, kept().map((l) => l.state)]).toEqual([null, 1, left_ ? ['unchecked'] : []])
    }
  })

  test('it stays until the next one leaves, which takes its place; a prompt that is closed leaves it', async () => {
    keep()
    const a = account(clock(), () => null)
    const closed = new DOMException('closed', 'NotAllowedError')
    const ids = () => kept().map((l) => [l.id, l.state])
    const next = { c: clock(), a, more: { id: idAt(2) } }
    let out = 0
    for (let i = 1; i <= 2; i++) {
      expect([await L.beforeNext(a.api, a.qc, K, 'transfer'), a.asked.length]).toEqual([null, i])
      expect(await caught(approve(L, { ...next, sign: () => Promise.reject(closed), send: async () => out++ }))).toBe(closed)
      expect([ids(), out]).toEqual([[[ID, 'unchecked']], 0])
    }
    const sign = async () => expect(ids()).toEqual([[ID, 'unchecked'], [idAt(2), 'asked']])
    expect(await approve(L, { ...next, sign, send: async () => (expect(ids()).toEqual([[idAt(2), 'sent']]), 'op') })).toBe('op')
    expect(store.size).toBe(0)
  })

  test('it ended after the next one was prepared, and nobody asked about it: nothing leaves, and the one after that asks', async () => {
    const line = 'Mamoru could not check your withdrawal. Look at History before you approve it again.'
    const a = account(clock(), () => null)
    let [asked, out] = [0, 0]
    const next = (sign: () => unknown = () => undefined) => caught(approve(L, { c: clock(), a, more: { id: idAt(2) }, sign: async () => (asked++, await sign()), send: async () => (out++, 'op') }))
    const isLine = (e: unknown) => expect([e instanceof L.SearchOver, (e as InstanceType<Lib['SearchOver']>).refusal?.message, kept().map((l) => l.id), out]).toEqual([true, line, [ID], 0])
    // With the prompt open, in another tab.
    isLine(await next(() => keep()))
    // Before it: nobody is asked for a passkey for it.
    isLine(await next())
    expect(asked).toBe(1)
    // It was asked about, and then somebody else looked for it again, and it ended the same.
    expect(await L.beforeNext(a.api, a.qc, K, 'transfer')).toBeNull()
    keep({ overAt: Date.now() - 1 })
    isLine(await next())
    expect([await L.beforeNext(a.api, a.qc, K, 'transfer'), await next(), out]).toEqual([null, { answered: 'op' }, 1] as never)
    // A clock that was ahead keeps nobody from their money. Nor does one of another kind or account.
    keep({ overAt: Date.now() + 60 * MIN })
    await L.beforeNext(a.api, a.qc, K, 'transfer')
    keep({ id: idAt(3), kind: 'renew' })
    keep({ id: idAt(4), accountKey: 'acct_b' })
    expect([await next(), out]).toEqual([{ answered: 'op' }, 2] as never)
  })

  describe('it is heard of while the question is on its way', () => {
    /** The search asks, the next one asks, the search hears `first`, and only then does the next one hear `second`. What is asked after that hears `third`. */
    const both = async (first: unknown, second: unknown, third: unknown, meanwhile: () => void = () => undefined) => {
      keep()
      const answers: ((v: unknown) => void)[] = []
      const a = account(clock(), (n) => (n > 2 ? third : new Promise((r) => answers.push(r))))
      L.goOnLooking(a.api, a.qc, [K], clock())
      await until(() => a.asked.length === 1)
      const told = L.beforeNext(a.api, a.qc, K, 'transfer')
      await until(() => a.asked.length === 2)
      answers[0]!(first)
      await turn()
      meanwhile()
      answers[1]!(second)
      return { a, told: await told }
    }
    const SENT_LINE = 'Your earlier withdrawal of 50.00 USDC was sent.'
    const LOOK = 'Mamoru could not check your withdrawal. Look at History before you approve it again.'

    test('"in hand" that comes after "sent": it is told that it was sent, and not that it is being checked', async () => {
      const { a, told } = await both(sent(), HAND, sent())
      expect([told, a.asked.length, a.ids, kept().length]).toEqual([SENT_LINE, 3, [ID, ID, ID], 0])
      expect(L.lostSends.checking(K, 'transfer')).toBe(false)
    })
    test('one that cannot be read after "sent": it is told, and nothing is prepared', async () => {
      for (const second of [null, new TypeError('down')]) {
        expect((await both(sent(), second, sent())).told).toBe(SENT_LINE)
        // Nor when the second one cannot be read either. Once, and no more.
        const { a, told } = await both(sent(), second, no(503, 'OPERATOR_UNAVAILABLE'))
        expect([told, a.asked.length, kept().length]).toEqual([LOOK, 3, 0])
      }
    })
    test('what is kept by then is what counts: that it never was sent, or that another tab looks for it', async () => {
      const never = await both(NEVER, null, null)
      expect([never.told, never.a.asked.length]).toEqual([null, 3])
      store.clear()
      const found = await both(null, null, null, () => keep({ state: 'lost', overAt: undefined }))
      expect(found.told).toBe('Mamoru is checking your withdrawal.')
    })
    test('it went, and it is in hand all the same: it is kept again, and looked for', async () => {
      const { a, told } = await both(sent(), null, HAND)
      expect([told, L.lostSends.checking(K, 'transfer')]).toEqual(['Mamoru is checking your withdrawal.', true])
      await until(() => a.asked.length >= 5)
    })
  })

  test('its day is over, so nobody asks about it any more: found in hand, the search runs for it', async () => {
    keep({ at: Date.now() - 26 * 60 * MIN, overAt: Date.now() - 25 * 60 * MIN, seenAt: Date.now() - 24 * 60 * MIN })
    let says: unknown = null
    const a = account(clock(), () => says)
    L.goOnLooking(a.api, a.qc, [K], clock())
    for (let i = 0; i < 20; i++) await turn()
    expect(a.asked.length).toBe(0)
    says = HAND
    expect(await L.beforeNext(a.api, a.qc, K, 'transfer')).toBe('Mamoru is checking your withdrawal.')
    await until(() => a.asked.length === 2)
    says = sent()
    await turn()
    L.askNow()
    await until(() => !L.lostSends.checking(K, 'transfer'))
    expect(kept().length).toBe(0)
  })

  test('it left more than seven days ago: found in hand, it is looked for and nothing else is prepared for seven days more, and its end is said as any other', async () => {
    const [t, day] = [Date.now(), 24 * 60 * MIN]
    try {
      for (const [says, state] of [[sent(), undefined], [NEVER, 'never']] as const) {
        keep({ at: t - 8 * day, overAt: t - 2 * day, closed: undefined })
        let now: unknown = HAND
        const P = await page()
        // The search asks at once, and then it sleeps until somebody wants to know.
        const a = account(clock(), () => now)
        expect(await P.beforeNext(a.api, a.qc, K, 'transfer')).toBe('Mamoru is checking your withdrawal.')
        expect([P.lostSends.checking(K, 'transfer'), kept().map((l) => l.state), P.lostSends.get(K).map((l) => P.onHome(l, []))]).toEqual([true, ['lost'], [true]])
        // Nor does the next tap sign another one, here or in a page that opens now.
        for (const Q of [P, await page()]) expect((await caught(approve(Q, { c: clock(), a, more: { id: idAt(2) } }))).message).toBe('Mamoru is checking your withdrawal.')
        await until(() => a.asked.length >= 3)
        setSystemTime(t + 7 * day - MIN)
        expect(P.lostSends.checking(K, 'transfer')).toBe(true)
        setSystemTime(t)
        now = says
        P.askNow()
        await until(() => !P.lostSends.checking(K, 'transfer'))
        expect(kept().map((l) => l.state) as unknown[]).toEqual(state ? [state] : [])
        if (state) expect([P.onHome(kept()[0]!, [], t + 7 * day - MIN), P.onHome(kept()[0]!, [], t + 7 * day + MIN)]).toEqual([true, false])
        P.lostSends.forget()
        store.clear()
      }
      // Nobody says what came of it: it goes seven days after it was found.
      keep({ at: t - 8 * day, overAt: t - 2 * day })
      const P = await page()
      const a = account(clock(), () => HAND)
      await P.beforeNext(a.api, a.qc, K, 'transfer')
      setSystemTime(t + 7 * day + MIN)
      expect(P.lostSends.checking(K, 'transfer')).toBe(false)
    } finally {
      setSystemTime()
    }
  })

  test('nobody is asked about another thing, another account, or one that is known', async () => {
    keep({ kind: 'renew' })
    keep({ id: idAt(2), accountKey: 'acct_b' })
    keep({ id: idAt(3), state: 'never' })
    const a = account(clock(), () => HAND)
    expect([await L.beforeNext(a.api, a.qc, K, 'transfer'), a.asked.length, store.size]).toEqual([null, 0, 3])
  })

  test('its line was closed: it is said no more, and it is still asked about', async () => {
    keep()
    L.lostSends.close(ID)
    expect([kept().map((l) => l.state), L.lostSends.get(K).some((l) => L.onHome(l, []))]).toEqual([['unchecked'], false])
    const a = account(clock(), () => sent())
    expect(await L.beforeNext(a.api, a.qc, K, 'transfer')).toBe('Your earlier withdrawal of 50.00 USDC was sent.')
    // One that it is known of is gone.
    keep({ state: 'never' })
    L.lostSends.close(ID)
    expect(store.size).toBe(0)
    // That it never was sent is no news to whoever closed it.
    keep({ closed: true })
    const b = account(clock(), () => NEVER)
    L.goOnLooking(b.api, b.qc, [K], clock())
    await until(() => kept().length === 0)
  })

  test('the session ended while it is looked for: nobody is asked again and again', async () => {
    keep({ state: 'lost' })
    lose('first')
    const a = account(clock(), () => no(401, 'SIGNED_OUT'))
    L.goOnLooking(a.api, a.qc, [K], clock())
    for (let i = 0; i < 20; i++) await turn()
    expect([a.asked.length, kept().map((l) => l.state)]).toEqual([1, ['lost']])
  })

  test('whatever prepares one of these asks first', async () => {
    const src = new URL('../../src/web/', import.meta.url).pathname
    const places: string[] = []
    for await (const f of new Bun.Glob('{lib,components,routes}/**/*.{ts,tsx}').scan(src)) {
      const text = await Bun.file(src + f).text()
      for (const m of text.matchAll(/\b(api\.(?:transfer|activate|stop|renew|returnHome|monadSell|bridgeOut|ethConvert|ethereumSibling|strategyMove)Prepare|askToSign)\(/g)) {
        // The one of the strategy is called from its screen, which asks.
        if (f === 'lib/strategy-approve.ts') continue
        places.push(f)
        expect([f, m[1], text.slice(Math.max(0, m.index - 900), m.index).includes('await beforeNext(')]).toEqual([f, m[1], true])
      }
    }
    expect([...new Set(places)].sort()).toEqual(['components/one-approval.tsx', 'components/other-chain-notice.tsx', 'components/strategy-flow.tsx', 'lib/leave-monad.ts', 'lib/one-approval.ts', 'lib/owner-flow.ts'])
  })
})

describe('another tab', () => {
  test('is at the same thing: the prompt is closed, nothing is sent, and it says where', async () => {
    const c = clock()
    const a = account(c, () => HAND)
    let close: (e: unknown) => void = () => undefined
    const first = caught(approve(L, { c, a, sign: () => new Promise((_, r) => (close = r)) }))
    const second = await page()
    tab = 'second'
    const out: string[] = []
    const again = (sign: (s: AbortSignal) => Promise<unknown>) => caught(approve(second, { c, a, more: { id: idAt(2) }, sign, send: async () => (out.push('second'), 'op') }))
    let signal: AbortSignal | undefined
    expect((await again((x) => ((signal = x), new Promise(() => undefined)))).message).toBe('Finish it in the other tab.')
    expect([signal!.aborted, kept().map((l) => l.id)]).toEqual([true, [ID]])
    // It asks for nothing that left, so nothing waits for it but the same thing.
    expect([second.lostSends.checking(K, 'transfer'), second.lostSends.open(K, 'renew')]).toEqual([false, undefined])
    close(new DOMException('closed', 'NotAllowedError'))
    await first
    await turn()
    expect([out.length, await again(async () => 'signed')]).toEqual([0, { answered: 'op' }] as never)
  })

  test('was at the same thing and is gone: it is approved here at once, and nothing is left of the other', async () => {
    for (const has_ of [locks, undefined]) {
      has(storage, has_)
      const c = clock()
      store.set(`mamoru:lost:${ID}`, JSON.stringify({ id: ID, accountKey: K, kind: 'transfer', at: c.now(), state: 'asked' }))
      const P = await page()
      expect(P.lostSends.open(K, 'transfer')).toBeUndefined()
      if (!has_) {
        // Without locks nobody can say that it is gone: it may have its prompt open, for as long as a prompt is.
        expect((await caught(approve(P, { c, a: account(c, () => HAND), more: { id: idAt(2) } }))).message).toBe('That approval was closed. Approve it again.')
        const t = c.now()
        P.goOnLooking(account(c, () => HAND).api, new QueryClient(), [K], c)
        await until(() => kept().length === 0)
        expect(c.now() - t).toBeLessThanOrEqual(2 * MIN + 2_000)
      }
      // Once the lock is here, with the prompt still open.
      const alone = async () => (await turn(), expect(kept().map((l) => l.id)).toEqual([idAt(2)]), 'op')
      expect(await approve(P, { c, a: account(c, () => HAND), more: { id: idAt(2) }, sign: alone, send: alone })).toBe('op')
      expect(store.size).toBe(0)
    }
  })

  test('has its prompt open for longer than any prompt: it is there as long as its lock is', async () => {
    const c = clock()
    void approve(L, { c, a: account(c, () => HAND), sign: () => new Promise(() => undefined) })
    await turn()
    const second = await page()
    const a = account(c, () => NEVER)
    const t = c.now()
    second.goOnLooking(a.api, a.qc, [K], c)
    await until(() => c.now() - t > 10 * MIN)
    expect(kept()).toMatchObject([{ state: 'asked' }])
    lose('first')
    await until(() => kept().length === 0)
    expect(a.asked.length).toBe(0)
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
    // A tab that is refused its lock knows of nobody's: it sends nothing, and leaves what the one that has it asked for.
    lose('first')
    tab = 'first'
    const third = approve(L, { ...over, sign: () => new Promise((yes) => setTimeout(() => yes('signed'), 20)) })
    await turn()
    has(storage, { ...locks, request: () => Promise.reject(new DOMException('no', 'InvalidStateError')) })
    expect((await caught(approve(second, { ...over, more: { id: idAt(2) } }))).message).toBe('That approval was closed. Approve it again.')
    expect(kept().map((l) => l.id)).toEqual([ID])
    expect([await third, out]).toEqual([2, 2])
    has(storage, locks)
    // The same when its passkey answered before the lock did.
    lose('first')
    locked.set(`mamoru:send:${K}:transfer`, { tab: 'first' })
    expect((await caught(approve(second, over))).message).toBe('Finish it in the other tab.')
    has(storage, { ...locks, request: async (...a: Parameters<typeof locks.request>) => (await turn(), locks.request(...a)) })
    expect((await caught(approve(second, over))).message).toBe('Finish it in the other tab.')
    expect([out, store.size]).toEqual([2, 0])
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
      await until(() => kept().length === 0)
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
    await until(() => kept().length === 0)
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
    await until(() => kept().length === 0)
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
    const shows = [queryKeys.ops(K), queryKeys.funding(K), queryKeys.strategy(K)]
    for (const key of shows) b.qc.setQueryData(key, { ops: [] })
    second.goOnLooking(b.api, b.qc, [K], c)
    L.lostSends.drop(ID)
    expect(await answer).toMatchObject({ opId: 'own-3-transfer' })
    await until(() => b.qc.getQueryState(queryKeys.ops(K))!.isInvalidated)
    expect(shows.map((key) => b.qc.getQueryState(key)!.isInvalidated)).toEqual([true, true, true])
    expect([b.asked.length, kept().length]).toEqual([0, 0])
  })

  test('closed by the owner while this page slept: it is not written back', async () => {
    const c = clock()
    const a = account(c, (n) => (n === 1 ? HAND : (store.clear(), NEVER)))
    expect((await caught(approve(L, { c, a }))).message).toBe('Your withdrawal of 50.00 USDC was not sent.')
    expect(store.size).toBe(0)
  })

  test('something that this version does not know is nothing, and it is left alone', async () => {
    const good = { id: 'p', accountKey: K, kind: 'transfer', at: Date.now(), state: 'lost' }
    const a = account(clock(), () => HAND)
    for (const bad of ['', '{', '{}', 'null', '[]', JSON.stringify({ ...good, kind: 'constructor' }), JSON.stringify({ ...good, kind: 'toString' }), JSON.stringify({ ...good, state: 'sending' }), JSON.stringify({ ...good, accountKey: 7 }), JSON.stringify({ ...good, id: 'q' })]) {
      store.set('mamoru:lost:p', bad)
      const P = await page()
      expect([bad, P.lostSends.get(K)]).toEqual([bad, []])
      P.goOnLooking(a.api, a.qc, [K])
      P.lostSends.forget()
      expect([bad, store.get('mamoru:lost:p')]).toEqual([bad, bad])
    }
    store.set('mamoru:lost:p', JSON.stringify(good))
    expect((await page()).lostSends.get(K)).toHaveLength(1)
  })

  test('an amount or a time that cannot be takes nothing away from it: it waits, and it is asked about', async () => {
    const now = Date.now()
    const good = { id: 'p', accountKey: K, kind: 'transfer', at: now, state: 'sent', amountUsdc: '50000000' }
    const read = async (more: object) => (store.set('mamoru:lost:p', JSON.stringify({ ...good, ...more })), (await page()).lostSends.get(K)[0]!)
    for (const amountUsdc of ['x', '-1', '1.5', '', 5e7, null, {}]) expect([amountUsdc, await read({ amountUsdc })]).toEqual([amountUsdc, { id: 'p', accountKey: K, kind: 'transfer', at: now, state: 'sent' }] as never)
    for (const at of ['x', null, -1, now + 60 * MIN, 1e300]) {
      const l = await read({ at })
      expect([at, l.amountUsdc, l.at >= now - 3 * MIN && l.at <= Date.now() - 3 * MIN]).toEqual([at, '50000000', true])
    }
    for (const t of ['x', null, -1, now + 60 * MIN]) for (const field of ['overAt', 'seenAt', 'since']) expect([field, t, await read({ state: 'never', [field]: t })]).toEqual([field, t, { ...good, state: 'never' }] as never)
    // A clock that was ahead does not make it wait.
    const c = clock()
    const a = account(c, () => NEVER)
    await read({ at: now + 60 * MIN })
    const P = await page()
    P.goOnLooking(a.api, a.qc, [K], c)
    await until(() => P.lostSends.get(K)[0]?.state === 'never')
    expect(c.now() - now).toBeLessThan(MIN)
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
  test('what came of it is kept for seven days from then, and for the whole day of its line', async () => {
    const [t, day] = [Date.now(), 24 * 60 * MIN]
    const a = account(clock(), () => HAND)
    // It was looked for for six days. Nobody reads it; it is read at once; or an hour before it goes.
    for (const [seenAt, end] of [[undefined, 13 * day], [6 * day, 13 * day], [13 * day - 60 * MIN, 14 * day - 60 * MIN]] as const) {
      store.set('mamoru:lost:p', JSON.stringify({ id: 'p', accountKey: K, kind: 'transfer', at: t, state: 'never', overAt: t + 6 * day, ...(seenAt === undefined ? {} : { seenAt: t + seenAt }) }))
      setSystemTime(t + end - 1)
      L.goOnLooking(a.api, a.qc, [K])
      expect([seenAt, L.lostSends.get(K).length, store.size]).toEqual([seenAt, 1, 1])
      setSystemTime(t + end)
      expect([seenAt, L.lostSends.get(K).length, store.size]).toEqual([seenAt, 0, 1])
      L.goOnLooking(a.api, a.qc, [K])
      expect(store.size).toBe(0)
      setSystemTime()
    }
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
    await until(() => kept().length === 0)
    // A refusal too: the next sign-in asks.
    const next = caught(approve(L, { c, a, send }))
    await turn()
    L.lostSends.forget()
    fail(no(409, 'INSUFFICIENT_FUNDS'))
    expect(await next).toMatchObject({ message: 'Mamoru is checking your withdrawal.', refusal: undefined })
    expect(L.lostSends.get(K)).toMatchObject([{ state: 'lost' }])
  })

  test('the session had ended: what it says is the answer to this one, and the next one asks', async () => {
    const c = clock()
    const a = account(c, () => no(401, 'SIGNED_OUT'))
    expect(await caught(approve(L, { c, a, send: () => Promise.reject(no(401, 'SIGNED_OUT')) }))).toMatchObject({ code: 'SIGNED_OUT' })
    expect([a.asked.length, L.lostSends.get(K)]).toMatchObject([1, [{ state: 'lost' }]])
  })

  test('signed out with the prompt open: what the passkey answers after it is not sent', async () => {
    const c = clock()
    let answer: (v: string) => void = () => undefined
    let out = 0
    let signal: AbortSignal | undefined
    const waiting = caught(approve(L, { c, a: account(c, () => HAND), sign: (x) => ((signal = x), new Promise((r) => (answer = r))), send: async () => out++ }))
    await turn()
    L.lostSends.forget()
    expect([(await waiting).name, signal!.aborted]).toEqual(['AbortError', true])
    answer('late')
    await turn()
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
    await until(() => kept().length === 0)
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
      await until(() => kept().length === 0)
    }
  })

  test('two tabs with two accounts take nothing from each other: only the end of a session puts things away', async () => {
    const c = clock()
    for (const [i, accountKey] of ['acct_a', 'acct_b'].entries()) void approve(L, { c, a: account(c, () => HAND), more: { id: idAt(i), accountKey }, send: () => new Promise(() => undefined) })
    await turn()
    const [a, b] = [await page(), await page()]
    const q = account(c, () => HAND)
    a.goOnLooking(q.api, q.qc, ['acct_a'], c)
    b.goOnLooking(q.api, q.qc, ['acct_b'], c)
    for (const t of [a, b]) expect([t.lostSends.checking('acct_a', 'transfer'), t.lostSends.checking('acct_b', 'transfer')]).toEqual([true, true])
    // What the other one has open, or is told of it, in every state that it can be in.
    const whole = { ...a.lostSends.get('acct_a')[0]!, why: 'said X' }
    expect(whole.amountUsdc).toBe('50000000')
    for (const more of [{ state: 'asked' }, { state: 'sent' }, { state: 'lost' }, { state: 'never', overAt: c.now() }, { state: 'unchecked', overAt: c.now() }]) {
      const row = JSON.stringify({ ...whole, ...more })
      store.set(`mamoru:lost:${idAt(0)}`, row)
      b.goOnLooking(q.api, q.qc, ['acct_b'], c)
      await turn()
      expect([more.state, store.get(`mamoru:lost:${idAt(0)}`), b.lostSends.get('acct_b').map((l) => l.accountKey)]).toEqual([more.state, row, ['acct_b']])
    }
    b.lostSends.forget()
    expect(kept().map((l) => [l.accountKey, l.amountUsdc, l.why])).toEqual([['acct_b', undefined, undefined]])
  })

  test('one that could not be checked goes on being looked for after another account was in this browser', async () => {
    const c = clock()
    await caught(approve(L, { c, a: account(c, () => null) }))
    expect(L.lostSends.get(K)[0]!.state).toBe('unchecked')
    const [second, back] = [await page(), await page()]
    const q = account(c, () => HAND)
    second.goOnLooking(q.api, q.qc, ['acct_b'], c)
    await turn()
    const b = account(c, () => NEVER)
    back.goOnLooking(b.api, b.qc, [K], c)
    await until(() => back.lostSends.get(K)[0]?.state === 'never')
    expect([q.asked.length, back.lostLine(back.lostSends.get(K)[0]!)]).toEqual([0, 'Your withdrawal of 50.00 USDC was not sent.'])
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
  test('goes from Home a day after it was first on the screen, as what it says of the account was so then; one that nobody read, a week after its end', async () => {
    const day = 24 * 60 * MIN
    const unread = { ...(await over('exit')), overAt: 0 }
    const l = { ...unread, seenAt: 5 * day }
    expect([L.onHome(l, [], 6 * day - 1), L.onHome(l, [], 6 * day), L.onHome(l, [l.id], 1)]).toEqual([true, false, false])
    expect([L.onHome(unread, [], 7 * day - 1), L.onHome(unread, [], 7 * day)]).toEqual([true, false])
    // One that is checked is said for as long as it is, and only once its answer is known to be lost. What goes from Ethereum has its own line for that,
    // and is said here once it is over (otto/mamoru#692).
    expect([L.onHome({ ...l, kind: 'bridge' }, [], 6 * day - 1), L.onHome({ ...l, kind: 'bridge' }, [], 6 * day)]).toEqual([true, false])
    const at = (state: LostSend['state'], kind: LostSend['kind'] = 'exit') => L.onHome({ ...l, kind, state, overAt: undefined }, [], 3 * day)
    expect([at('lost'), at('sent'), at('asked'), at('lost', 'bridge')]).toEqual([true, false, false, false])
  })
  test('its day begins once, when it is first on a screen, for every tab and for the next page', async () => {
    const { id } = await over('exit', no(502, 'APPROVAL_NOT_CHECKED'))
    const second = await page()
    const at = () => [L, second].map((P) => P.lostSends.get(K)[0]!.seenAt)
    expect(at()).toEqual([undefined, undefined])
    const t = Date.now()
    L.lostSends.seen(id)
    const [first] = at()
    expect([first! >= t, at()]).toEqual([true, [first, first]])
    setSystemTime(t + 60 * MIN)
    second.lostSends.seen(id)
    L.lostSends.seen(id)
    expect([at(), (await page()).lostSends.get(K)[0]!.seenAt]).toEqual([[first, first], first])
    setSystemTime()
    // It was not sent, as is known later: that is another line, which nobody has read.
    const c = clock()
    const b = account(c, () => NEVER)
    second.goOnLooking(b.api, b.qc, [K], c)
    await until(() => second.lostSends.get(K)[0]?.state === 'never')
    expect(at()).toEqual([undefined, undefined])
    // Only what is over has a line that ends.
    for (const state of ['asked', 'sent', 'lost'] as const) {
      store.set(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey: K, kind: 'exit', at: Date.now(), state }))
      L.lostSends.seen(id)
      expect([state, kept()[0]!.seenAt]).toEqual([state, undefined])
    }
  })
  test('two that nobody read, in an account that is opened in the last of their seven days: the second has its seven days from when the first is on the screen', async () => {
    const [t, day] = [Date.now(), 24 * 60 * MIN]
    const keep = (id: string, more: Partial<LostSend> = {}) => store.set(`mamoru:lost:${id}`, JSON.stringify({ id, accountKey: K, kind: 'exit', at: t - 7 * day, state: 'never', overAt: t - 6.5 * day, ...more }))
    const [one, two, open_, read] = [1, 2, 3, 4].map(idAt) as [string, string, string, string]
    keep(one)
    keep(two)
    keep(open_, { at: t, state: 'lost', overAt: undefined })
    keep(read, { overAt: t - 6.9 * day, seenAt: t - 0.5 * day })
    const all = [one, two, open_, read]
    const ends = () => L.lostSends.get(K).filter((l) => l.state === 'never').map((l) => (L.lineUntil(l) - t) / day)
    try {
      expect(ends()).toEqual([0.5, 0.5, 0.5])
      setSystemTime(t)
      L.lostSends.seen(one, all)
      expect(ends()).toEqual([1, 7, 0.5])
      // Once, for every tab, as the day of the first one.
      const second = await page()
      setSystemTime(t + 60 * MIN)
      second.lostSends.seen(one, all)
      expect(ends()).toEqual([1, 7, 0.5])
      // What is not over has no line that waits.
      expect(L.lostSends.get(K).find((l) => l.id === open_)?.since).toBeUndefined()
      // The first is over and the account is opened again: the second has its own whole day.
      setSystemTime(t + 6 * day)
      expect(L.lostSends.get(K).filter((l) => l.state === 'never' && L.onHome(l, [])).map((l) => l.id)).toEqual([two])
      L.lostSends.seen(two, [two])
      expect(L.lostSends.get(K).filter((l) => l.id === two).map((l) => (L.lineUntil(l) - t) / day)).toEqual([7])
    } finally {
      setSystemTime()
    }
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
  const all = (['sent', 'lost', 'never', 'unchecked'] as const).flatMap((state) => kinds.map((kind) => [state, L.lostLine({ kind, state, amountUsdc: '50000000' })] as const))
  for (const [state, s] of all) {
    expect(s).not.toMatch(/network|chain|confirmation|operator|transaction|try again|nothing|^It /i)
    // Only the one that is known says it.
    expect([state, /not sent|did not get/.test(s)]).toEqual([state, state === 'never'])
  }
  const of = (state: LostSend['state'], kind: LostSend['kind'], amountUsdc?: string) => L.lostLine({ state, kind, amountUsdc })
  expect([of('lost', 'activate'), of('never', 'activate'), of('unchecked', 'activate')]).toEqual(['Mamoru is checking that it started.', 'Mamoru did not get your approval to start.', 'Mamoru could not check that it started. Look at History before you approve it again.'])
  expect([of('sent', 'sibling'), of('never', 'sibling'), of('unchecked', 'sibling')]).toEqual(['Mamoru is checking your approval on Ethereum.', 'Your approval on Ethereum was not sent.', 'Mamoru could not check your approval on Ethereum. Look at your account before you approve it again.'])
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
