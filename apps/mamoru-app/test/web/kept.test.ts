import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { FundingView, OpView, SessionView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { queryKeys, vsIdleShown, vsIdleOldSince } from '../../src/web/api/queries.ts'
import { lockNow } from '../../src/web/components/settings-menu.tsx'
import { vsIdleFixture } from '../../src/web/fixtures/client.ts'
import { dashboardV23, dashboardV23TwoVaults, rowanFunding, withStuckTransfer } from '../../src/web/fixtures/money.ts'
import { rowanAfterMove } from '../../src/web/fixtures/rowan-after.ts'
import { strategyFunding } from '../../src/web/fixtures/strategies.ts'
import { outs, withSent } from '../../src/web/lib/at-once.ts'
import { historyRows, lastLines } from '../../src/web/lib/history.ts'
import { clearOf, forgetKept, fromKept, hasKept, KEEP_MS, keepAccount, KEPT_KEY, keptShown, onKeptGone, onKeptOver, OPENING_KEY, openKept, openWithout, sessionAgain, setClear, settleKept } from '../../src/web/lib/kept.ts'
import { LOCK_KEY } from '../../src/web/lib/lock.ts'
import { approveOnce } from '../../src/web/lib/lost-answer.ts'
import { afterSignOut } from '../../src/web/lib/use-log-out.ts'
import { afterForeignLockChange } from '../../src/web/routes/root.tsx'
import { jar } from './mark.ts'

// otto/mamoru#682: what the browser keeps between two visits, what it never does, and when it goes.

const VS = vsIdleFixture()
const KEY = 'acct_5a7e'
const SAFE = `0x${'5a7e'.repeat(10)}` as const
const T0 = Date.parse('2027-01-01T10:00:00Z')

const fake = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: (i: number) => [...m.keys()][i] ?? null, get length() { return m.size } } as Storage
}
const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const put = (value: Storage | undefined, was?: PropertyDescriptor) =>
  value ? Object.defineProperty(globalThis, 'localStorage', { value, configurable: true, writable: true }) : was ? Object.defineProperty(globalThis, 'localStorage', was) : Reflect.deleteProperty(globalThis, 'localStorage')
const MARK = 'mark-5a7e'
let cookies: ReturnType<typeof jar>
beforeEach(() => {
  put(fake())
  cookies = jar(MARK)
  // Nothing kept: this visit's reads are its own.
  openKept(new QueryClient())
})
afterEach(() => {
  forgetKept()
  put(undefined, real)
  cookies.back()
})

const session = (over: Partial<SessionView> = {}): SessionView => ({ userId: 'u_5a7e', mark: MARK, email: 'somebody@example.com', accountKey: KEY, address: SAFE, passkeyRef: 'ref-5a7e', strategies: true, sleeves: [{ accountKey: KEY, chainId: 8453, chain: 'Base', address: SAFE }], ...over })
const funding = (over: Partial<FundingView> = {}) => ({ address: SAFE, deployed: true, block: 1, usdc: '85080000', eth: '0', capUsdc: '1000000000', cbbtc: '0', gasReserveWei: '0', active: true, positions: [], ...over }) as unknown as FundingView
const op = (n: number, over: Partial<OpView> = {}) => ({ opId: `own-${n}-transfer`, kind: 'transfer', state: 'confirmed', amountUsdc: '1000000', to: SAFE, updatedAt: new Date(T0 - 86_400_000 + n * 60_000).toISOString(), txHash: `0x${n}`, ...over }) as unknown as OpView
const ops = (n: number) => Array.from({ length: n }, (_, i) => op(i + 1)).reverse()

/** A tab where this visit's reads are in. */
function visited(o: { session?: SessionView | null; funding?: FundingView; ops?: OpView[]; at?: number } = {}) {
  const qc = new QueryClient()
  const at = { updatedAt: o.at ?? T0 }
  qc.setQueryData(queryKeys.session, o.session === undefined ? session() : o.session, at)
  qc.setQueryData(queryKeys.funding(KEY), o.funding ?? funding(), at)
  qc.setQueryData(queryKeys.ops(KEY), { ops: o.ops ?? ops(3) }, at)
  qc.setQueryData([...queryKeys.vsIdle(KEY), 'usdc'], { answer: VS }, at)
  return qc
}
const stored = () => localStorage.getItem(KEPT_KEY)
/** The next visit: the page opens `after` the last one's reads, and reaches the screen. */
function next(after = 60_000) {
  const qc = new QueryClient()
  const painted = openKept(qc, T0 + after)
  return { qc, painted }
}

describe('the next visit opens painted (#682)', () => {
  test('with the balance, the state, the history and the earnings, each as old as it is', () => {
    keepAccount(visited(), KEY, lastLines)
    expect(hasKept()).toBe(true)
    const { qc, painted } = next()
    expect(painted).toBe(true)
    expect(qc.getQueryData<SessionView>(queryKeys.session)?.accountKey).toBe(KEY)
    expect(qc.getQueryData<FundingView>(queryKeys.funding(KEY))?.usdc).toBe('85080000')
    expect(qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(KEY))?.ops).toHaveLength(3)
    expect(qc.getQueryData<{ answer: unknown }>([...queryKeys.vsIdle(KEY), 'usdc'])?.answer).toEqual(JSON.parse(JSON.stringify(VS)))
    expect(qc.getQueryState(queryKeys.funding(KEY))?.dataUpdatedAt).toBe(T0)
    expect(fromKept('funding', T0)).toBe(true)
  })

  test('a withdrawal is on its way: the reading from before it is there again, for its own account', () => {
    const was = { total: 85_080_000n, block: 1, at: T0 - 5_000 }
    setClear(KEY, was)
    keepAccount(visited(), KEY, lastLines)
    setClear(KEY, { total: 0n, block: 0, at: 0 })
    next()
    expect([clearOf(KEY), clearOf('acct_b')]).toEqual([was, null])
    // One whose block or time is no number is nothing to compare with.
    for (const wrong of [{ block: 'x' }, { block: null }, { at: 'x' }, { at: undefined }]) {
      localStorage.clear()
      openKept(new QueryClient())
      setClear(KEY, was)
      keepAccount(visited(), KEY, lastLines)
      const k = JSON.parse(stored()!)
      localStorage.setItem(KEPT_KEY, JSON.stringify({ ...k, funding: { ...k.funding, before: { ...k.funding.before, ...wrong } } }))
      setClear(KEY, { ...was, total: 1n })
      expect([next().painted, clearOf(KEY)?.total]).toEqual([true, 1n])
    }
    // The copy's own reading is one to compare with: nothing beside it.
    setClear(KEY, { ...was, at: T0 + 60_000 })
    keepAccount(visited({ at: T0 + 60_000 }), KEY, lastLines)
    expect(JSON.parse(stored()!).funding.at).toBe(T0 + 60_000)
    expect(JSON.parse(stored()!).funding.before).toBeUndefined()
  })

  test('the first read of this visit ends it: from then on nothing is of an earlier one', () => {
    keepAccount(visited(), KEY, lastLines)
    const { qc } = next()
    qc.setQueryData(queryKeys.funding(KEY), funding({ usdc: '1' }), { updatedAt: T0 + 61_000 })
    expect(fromKept('funding', qc.getQueryState(queryKeys.funding(KEY))!.dataUpdatedAt)).toBe(false)
    expect(fromKept('funding', 0)).toBe(false)
  })

  test('it holds no address that money could go to, no email, no user id and no passkey', () => {
    const paid = op(1, { from: SAFE, tier: 'all', vaultOut: [] })
    keepAccount(visited({ funding: funding({ remote: { chainId: 143, address: SAFE, ready: true } } as never), ops: [paid] }), KEY, lastLines)
    for (const secret of ['5a7e5a7e', 'example.com', 'u_5a7e', 'ref-5a7e']) expect([secret, stored()!.includes(secret)]).toEqual([secret, false])
    // The line reads the same, with whom it paid in its short form.
    const back = next().qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(KEY))!.ops
    expect(historyRows(back).map((r) => r.text)).toEqual(historyRows([paid]).map((r) => r.text))
    expect(back[0]!.to as string).toBe('0x5a7e…5a7e')
  })

  test('nor any other whole address, wherever it is: only of a pool, a vault or a token, which are public', () => {
    const PUBLIC = new Set(['pool', 'vault', 'token', 'tokenIn', 'tokenOut'].map((n, i) => [n, `0x${String(i + 1).repeat(40)}`] as const).map(([, a]) => a))
    const [pool, vault, token, tokenIn, tokenOut] = [...PUBLIC]
    const paid = [op(1, { from: SAFE, vaultOut: [{ vault, amountUsdc: '1' }], unwind: [{ pool, tokenId: '1', bps: 1 }], swapBack: [{ token, pool, tokenIn, tokenOut }] } as never), op(2, { note: `it went to ${SAFE}.`, others: [SAFE] } as never)]
    for (const f of [rowanFunding('flight'), rowanAfterMove(), withStuckTransfer(), dashboardV23(), dashboardV23TwoVaults(), strategyFunding('mix')]) {
      keepAccount(visited({ funding: f, ops: paid }), KEY, lastLines)
      const whole = new Set(stored()!.match(/0x[0-9a-f]{40}(?![0-9a-f])/gi))
      expect([...whole].sort()).toEqual([...PUBLIC].sort())
    }
  })

  test('nor the name of whom it paid', () => {
    keepAccount(visited({ ops: [op(1, { to: 'somebody.eth' as never })] }), KEY, lastLines)
    expect(stored()).not.toContain('somebody')
    expect(historyRows(next().qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(KEY))!.ops)).toHaveLength(1)
  })

  test('the short form stays when a page that is still on its copy keeps the account again', () => {
    keepAccount(visited(), KEY, lastLines)
    const { qc } = next()
    for (const [key, data] of [[queryKeys.session, session()], [queryKeys.funding(KEY), funding()]] as const) qc.setQueryData(key, data, { updatedAt: T0 + 61_000 })
    keepAccount(qc, KEY, lastLines)
    expect(JSON.parse(stored()!).ops.data.ops.map((o: OpView) => o.to)).toEqual(['0x5a7e…5a7e', '0x5a7e…5a7e', '0x5a7e…5a7e'])
  })

  test('a field that the session has tomorrow is not kept by itself', () => {
    keepAccount(visited({ session: session({ tomorrow: 'something' } as never) }), KEY, lastLines)
    expect(stored()).not.toContain('tomorrow')
  })

  test('20 lines of History, the newest, and the steps behind them', () => {
    keepAccount(visited({ ops: ops(45) }), KEY, lastLines)
    const back = next().qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(KEY))!.ops
    expect(historyRows(back).map((r) => r.text)).toEqual(historyRows(ops(45)).slice(0, 20).map((r) => r.text))
    expect(back.map((o) => o.opId)).toEqual(ops(45).slice(0, 20).map((o) => o.opId))
  })

  test('earnings of an earlier visit are shown however old, with no age of their own, until this visit knows better', () => {
    const q = { data: VS, dataUpdatedAt: T0, fetchStatus: 'fetching', isError: false }
    const now = T0 + 3 * 86_400_000
    expect(vsIdleShown(q, now)).toBeNull()
    expect(vsIdleShown({ ...q, kept: true }, now)).toEqual(VS)
    expect(vsIdleOldSince({ ...q, kept: true }, now)).toBeNull()
    expect(vsIdleShown({ ...q, kept: true, isError: true }, now)).toBeNull()
  })
})

test('the lines are counted as the page shows them, with what the owner chose among them', () => {
  const choices = Array.from({ length: 5 }, (_, i) => ({ id: i + 1, strategy: 'vault' as const, policyId: null, approvedAt: new Date(T0 + i * 60_000).toISOString() }))
  const all = ops(45)
  const shown = historyRows(all, { choices }).slice(0, 20)
  expect(historyRows(lastLines(all, undefined, { choices }), { choices }).slice(0, 20).map((r) => r.id)).toEqual(shown.map((r) => r.id))
  expect(lastLines(all, undefined, { choices }).length).toBe(shown.filter((r) => r.entry.type === 'op').length)
})

describe('what is not kept', () => {
  const none: [string, () => QueryClient][] = [
    ['an operator looking at the account', () => visited({ session: session({ readOnly: true }) })],
    ['no session', () => visited({ session: null })],
    ['another account than the one on screen', () => visited({ session: session({ accountKey: 'acct_other' }) })],
    ['a session whose mark the browser does not hold', () => visited({ session: session({ mark: 'mark-other' }) })],
    ['a session of a Worker that has no mark', () => visited({ session: session({ mark: undefined }) })],
    ['a reading that came from the chain alone', () => visited({ funding: funding({ source: 'chain' } as never) })],
  ]
  for (const [name, qc] of none)
    test(name, () => {
      keepAccount(qc(), KEY, lastLines)
      expect(stored()).toBeNull()
    })

  test('anything while this device is locked', () => {
    localStorage.setItem(LOCK_KEY, JSON.stringify({ accountKey: KEY, at: T0, id: 'l1' }))
    keepAccount(visited(), KEY, lastLines)
    expect(stored()).toBeNull()
  })

  test('the session of an earlier visit does not vouch for a reading of this one', () => {
    keepAccount(visited(), KEY, lastLines)
    const { qc } = next()
    const before = stored()
    qc.setQueryData(queryKeys.funding(KEY), funding({ usdc: '7' }), { updatedAt: T0 + 61_000 })
    keepAccount(qc, KEY, lastLines)
    expect(stored()).toBe(before)
    qc.setQueryData(queryKeys.session, session(), { updatedAt: T0 + 61_000 })
    keepAccount(qc, KEY, lastLines)
    expect(stored()).toContain('"usdc":"7"')
  })

  test('an account with nothing in it opens as it does today', () => {
    keepAccount(visited(), KEY, lastLines)
    keepAccount(visited({ funding: funding({ usdc: '0' }) }), KEY, null)
    expect(stored()).not.toContain('usdc')
    expect([hasKept(), next().painted]).toEqual([false, false])
  })
})

describe('it is painted only for whom this browser is signed in as', () => {
  const kept = () => keepAccount(visited(), KEY, lastLines)

  test('a session that is gone, or is of somebody else, paints nothing and takes the copy away', () => {
    // The cookies were deleted; another person signed in; the Worker is one from before the mark.
    for (const now of [null, 'mark-of-another', '']) {
      cookies.set(MARK)
      kept()
      expect(stored()).not.toBeNull()
      cookies.set(now)
      expect([now, next().painted, stored()]).toEqual([now, false, null])
    }
  })

  test('a tab that reads on after a sign-out in another one keeps nothing', async () => {
    const other = visited()
    kept()
    await afterSignOut(visited(), async () => undefined, async () => undefined)
    // Its balance was on its way, and it has not heard yet.
    other.setQueryData(queryKeys.funding(KEY), funding({ usdc: '9' }), { updatedAt: T0 + 5_000 })
    keepAccount(other, KEY, lastLines)
    expect(stored()).toBeNull()
  })

  test('nor over the account that signed in there since', () => {
    const other = visited()
    cookies.set('mark-b')
    const b = session({ accountKey: 'acct_b', mark: 'mark-b' })
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.session, b, { updatedAt: T0 })
    qc.setQueryData(queryKeys.funding('acct_b'), funding(), { updatedAt: T0 })
    keepAccount(qc, 'acct_b', lastLines)
    const copy = stored()
    expect(copy).toContain('acct_b')
    keepAccount(other, KEY, lastLines)
    expect(stored()).toBe(copy)
  })

  test('one that was written at the last moment all the same is worth nothing', () => {
    kept()
    const late = stored()!
    cookies.set(null)
    localStorage.setItem(KEPT_KEY, late)
    expect([next().painted, stored()]).toEqual([false, null])
  })
})

describe('when it goes', () => {
  const kept = () => keepAccount(visited(), KEY, lastLines)

  test('after 7 days, and with a clock that went back', () => {
    for (const after of [KEEP_MS, -1]) {
      kept()
      expect([after, next(after).painted, stored()]).toEqual([after, false, null])
    }
    kept()
    expect(next(KEEP_MS - 1).painted).toBe(true)
  })

  test('with a sign-out, and nothing that ends later puts it back', async () => {
    const qc = visited()
    kept()
    await afterSignOut(qc, async () => undefined, async () => undefined)
    expect(stored()).toBeNull()
    qc.setQueryData(queryKeys.funding(KEY), funding())
    keepAccount(qc, KEY, lastLines)
    expect(stored()).toBeNull()
  })

  const was = { total: 85_080_000n, block: 1, at: T0 }
  /** When a withdrawal left from here, by this clock: noted, and what there is of it. */
  const left = (accountKey = KEY) => withSent([], [{ id: `p-${accountKey}`, accountKey, kind: 'transfer', amountUsdc: '1000000', state: 'sent', at: T0 }])
  const at = (accountKey = KEY) => outs([op(9, { state: 'submitted', prepareId: `p-${accountKey}`, updatedAt: new Date(T0).toISOString() })], T0)[0]!.at

  test('with it goes the reading that the next ones are compared with, and when each one left, also in this page', async () => {
    const ways: [string, () => unknown][] = [
      ['signed out', () => afterSignOut(visited(), async () => undefined, async () => undefined)],
      ['locked', () => lockNow(visited(), KEY, () => undefined, async () => true)],
      ['locked elsewhere', () => afterForeignLockChange(visited(), 'locked')],
      ['another account', () => settleKept(session({ accountKey: 'acct_b' }))],
      ['a support view of the same account', () => settleKept(session({ readOnly: true }))],
    ]
    for (const [what, go] of ways) {
      setClear(KEY, was)
      left()
      expect([what, at()]).toEqual([what, T0])
      await go()
      expect([what, clearOf(KEY), at()]).toEqual([what, null, 0])
    }
    setClear(KEY, was)
    left()
    settleKept(session())
    expect([clearOf(KEY), at()]).toEqual([was, T0])
  })

  test('the page of another account may have begun by then: what it has noted is its own, and stays', () => {
    for (const copy of [true, false]) {
      localStorage.clear()
      if (copy) keepAccount(visited(), KEY, lastLines)
      expect(stored() !== null).toBe(copy)
      for (const key of [KEY, 'acct_b']) setClear(key, was), left(key)
      settleKept(session({ accountKey: 'acct_b' }))
      expect([clearOf(KEY), at(), clearOf('acct_b'), at('acct_b'), stored()]).toEqual([null, 0, was, T0, null])
    }
  })

  test('with a lock, here or in another tab', async () => {
    kept()
    await lockNow(visited(), KEY, () => undefined, async () => true)
    expect(stored()).toBeNull()
    kept()
    await afterForeignLockChange(visited(), 'locked')
    expect(stored()).toBeNull()
  })

  test('another tab that signs out, or in to another account, is heard; its own readings and a lock there are not', () => {
    const had = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const win = new EventTarget()
    Object.defineProperty(globalThis, 'window', { value: win, configurable: true, writable: true })
    try {
      let heard = 0
      let mine: string | undefined = KEY
      const stop = onKeptGone(() => mine, () => void heard++)
      const say = (key: string | null = KEPT_KEY, newValue: string | null = stored()) => (win.dispatchEvent(Object.assign(new Event('storage'), { key, newValue })), heard)
      kept()
      expect(say()).toBe(0)
      forgetKept()
      expect([say('something else'), say()]).toEqual([0, 1])
      localStorage.setItem(KEPT_KEY, JSON.stringify({ v: 2, accountKey: 'acct_other', mark: 'm' }))
      expect(say()).toBe(2)
      // By now this tab may have written its own again: what the other one did is in the event.
      kept()
      expect(say(KEPT_KEY, null)).toBe(3)
      localStorage.setItem(LOCK_KEY, 'anything')
      expect(say(KEPT_KEY, null)).toBe(3)
      localStorage.removeItem(LOCK_KEY)
      mine = undefined
      expect(say(KEPT_KEY, null)).toBe(3)
      stop()
      mine = KEY
      expect(say(KEPT_KEY, null)).toBe(3)
    } finally {
      if (had) Object.defineProperty(globalThis, 'window', had)
      else Reflect.deleteProperty(globalThis, 'window')
    }
  })

  test('a lock on this device paints nothing and takes it away', () => {
    kept()
    localStorage.setItem(LOCK_KEY, 'anything')
    expect([next().painted, stored()]).toEqual([false, null])
  })

  test('with a session that ended, another account, or a support view', () => {
    for (const s of [null, session({ accountKey: 'acct_other' }), session({ accountKey: undefined }), session({ readOnly: true })]) {
      kept()
      settleKept(s)
      expect(stored()).toBeNull()
    }
    kept()
    settleKept(session())
    expect(stored()).not.toBeNull()
  })

  test('a copy whose opening broke is not opened again, also after the app was closed; the next one is', () => {
    kept()
    expect(next().painted).toBe(true)
    expect([next().painted, next().painted]).toEqual([false, false])
    // That visit reaches the screen without it, and makes another.
    keptShown()
    keepAccount(visited({ at: T0 + 90_000 }), KEY, lastLines)
    expect(next(120_000).painted).toBe(true)
    keptShown()
    expect([localStorage.getItem(OPENING_KEY), next(150_000).painted]).toEqual([null, true])
  })

  test('another tab that opens without it does not say that the first one reached the screen', () => {
    kept()
    expect(next().painted).toBe(true)
    expect(next().painted).toBe(false)
    keptShown()
    expect(localStorage.getItem(OPENING_KEY)).toBe(String(T0))
  })

  test('on a page that stays open, offline, each read by its own time', async () => {
    const over = async (old: 'session' | 'funding' | 'ops' | 'vsIdle', read?: (qc: QueryClient) => void) => {
      const was = visited({ at: Date.now() - 60_000 })
      const keys = { session: queryKeys.session, funding: queryKeys.funding(KEY), ops: queryKeys.ops(KEY), vsIdle: [...queryKeys.vsIdle(KEY), 'usdc'] }
      // Almost 7 days old: it ends in 20 ms.
      was.setQueryData(keys[old], was.getQueryData(keys[old]), { updatedAt: Date.now() - KEEP_MS + 20 })
      keepAccount(was, KEY, lastLines)
      const qc = new QueryClient()
      expect(openKept(qc)).toBe(true)
      keptShown()
      read?.(qc)
      let heard = 0
      const stop = onKeptOver(qc, () => void heard++, 5)
      await new Promise((r) => setTimeout(r, 60))
      stop()
      const left = JSON.parse(stored() ?? 'null')
      return [heard, left === null ? 'nothing' : Object.keys(keys).filter((k) => left[k]).join(' '), ...Object.values(keys).map((k) => qc.getQueryData(k) !== undefined)]
    }
    const ALL = 'session funding ops vsIdle'
    // The session or the balance: the page stands on them.
    expect(await over('session')).toEqual([1, 'nothing', true, true, true, true])
    expect(await over('funding')).toEqual([1, 'nothing', true, true, true, true])
    // The history or the earnings: that one alone, from the page and from what is kept.
    expect(await over('ops')).toEqual([0, 'session funding vsIdle', true, true, false, true])
    expect(await over('vsIdle')).toEqual([0, 'session funding ops', true, true, true, false])
    // What this visit read is not an earlier one's.
    expect(await over('session', (qc) => qc.setQueryData(queryKeys.session, session()))).toEqual([0, ALL, true, true, true, true])
    expect(await over('ops', (qc) => qc.setQueryData(queryKeys.ops(KEY), { ops: [] }))).toEqual([0, ALL, true, true, true, true])
    // Another tab has kept a newer one since.
    expect(await over('ops', () => localStorage.setItem(KEPT_KEY, JSON.stringify({ ...JSON.parse(stored()!), ops: { at: Date.now(), data: { ops: [] } } })))).toEqual([0, ALL, true, true, false, true])
  })

  describe('one read goes from the copy, and nothing else', () => {
    /** A page whose history is over, and what its storage does meanwhile. */
    const over = async (storage: Partial<Storage>) => {
      const was = visited({ at: Date.now() - 60_000 })
      was.setQueryData(queryKeys.ops(KEY), was.getQueryData(queryKeys.ops(KEY)), { updatedAt: Date.now() - KEEP_MS + 20 })
      keepAccount(was, KEY, lastLines)
      const qc = new QueryClient()
      expect(openKept(qc)).toBe(true)
      keptShown()
      const own = localStorage
      put({ ...own, ...storage } as Storage)
      const stop = onKeptOver(qc, () => undefined, 5)
      await new Promise((r) => setTimeout(r, 60))
      stop()
      put(own)
      return { qc, left: JSON.parse(stored()!) }
    }
    test('another tab keeps a newer one in between: that one stays', async () => {
      const now = Date.now()
      const own = localStorage
      let read = 0
      const { left } = await over({
        getItem: (k) => {
          const had = own.getItem(k)
          // Right after this page has read the old one.
          if (k === KEPT_KEY && !read++) own.setItem(k, JSON.stringify({ ...JSON.parse(had!), ops: { at: now, data: { ops: [] } } }))
          return had
        },
      })
      expect([read > 1, left.ops]).toEqual([true, { at: now, data: { ops: [] } }])
    })
    test('a storage that does not write: no other tab hears a sign-out, and the old one is not painted', async () => {
      const gone: string[] = []
      const { qc, left } = await over({ setItem: () => { throw new Error('full') }, removeItem: (k) => void gone.push(k) })
      expect([gone, Object.keys(left), qc.getQueryData(queryKeys.ops(KEY))]).toEqual([[], ['v', 'accountKey', 'mark', 'session', 'funding', 'ops', 'vsIdle'], undefined])
    })
  })

  test('and the history or the earnings that are too old are not painted with the rest', () => {
    const was = visited()
    was.setQueryData(queryKeys.ops(KEY), { ops: ops(3) }, { updatedAt: T0 - KEEP_MS + 30_000 })
    keepAccount(was, KEY, lastLines)
    const { qc, painted } = next()
    expect([painted, qc.getQueryData(queryKeys.ops(KEY)), qc.getQueryData<FundingView>(queryKeys.funding(KEY))?.usdc]).toEqual([true, undefined, '85080000'])
    expect(Object.keys(JSON.parse(stored()!))).toEqual(['v', 'accountKey', 'mark', 'session', 'funding', 'vsIdle'])
  })

  test('a session that cannot be read is read again, soon and then less often, until it is', async () => {
    kept()
    const { qc } = next()
    const again = () => sessionAgain(qc.getQueryState(queryKeys.session)!)
    const fails = () => qc.fetchQuery({ queryKey: queryKeys.session, queryFn: () => Promise.reject(new Error('down')), retry: false }).catch(() => undefined)
    // Its first read is on its way: nothing to do yet.
    expect(again()).toBe(false)
    await fails()
    expect(again()).toBe(5_000)
    await fails()
    await fails()
    expect(again()).toBe(15_000)
    await qc.fetchQuery({ queryKey: queryKeys.session, queryFn: () => session() })
    expect(again()).toBe(false)
    // One that this visit did read says so, as today.
    await fails()
    expect(again()).toBe(false)
  })

  test('a copy that does not read, of another shape or of two accounts opens nothing', () => {
    kept()
    const good = JSON.parse(stored()!)
    for (const bad of ['{', 'null', '[]', JSON.stringify({ ...good, v: 0 }), JSON.stringify({ ...good, accountKey: 'acct_other' }), JSON.stringify({ ...good, session: undefined }), JSON.stringify({ ...good, funding: { data: {} } })]) {
      localStorage.setItem(KEPT_KEY, bad)
      expect([bad.slice(0, 20), next().painted, stored()]).toEqual([bad.slice(0, 20), false, null])
    }
  })

  test('a storage that throws, whole or in part, never breaks the page before its first paint', () => {
    const no = () => { throw new Error('blocked') }
    kept()
    const copy = stored()!
    const has = { ...fake(), getItem: (k: string) => (k === KEPT_KEY ? copy : null) }
    for (const broken of [{ ...fake(), getItem: no, setItem: no, removeItem: no }, { ...has, setItem: no }, { ...has, removeItem: no }, { ...has, setItem: no, removeItem: no }]) {
      put(broken as Storage)
      expect(() => (next(), keptShown(), kept(), forgetKept(), settleKept(null))).not.toThrow()
    }
    // Where an opening cannot be marked, one that breaks could not be told: it opens without the copy.
    put({ ...has, setItem: no } as Storage)
    expect(next().painted).toBe(false)
    Object.defineProperty(globalThis, 'localStorage', { get: no, configurable: true })
    expect(() => (next(), keptShown(), kept(), forgetKept(), hasKept())).not.toThrow()
  })
})

test('a page that breaks on the copy opens again with none of it; one that breaks later breaks as ever', () => {
  const kept = () => keepAccount(visited(), KEY, lastLines)
  kept()
  const { qc } = next()
  // What this visit read stays.
  qc.setQueryData(queryKeys.funding(KEY), funding({ usdc: '7' }))
  expect([openWithout(qc), stored()]).toEqual([true, null])
  expect([queryKeys.session, queryKeys.funding(KEY), queryKeys.ops(KEY)].map((k) => qc.getQueryState(k)?.status)).toEqual(['pending', 'success', 'pending'])
  kept()
  expect([openWithout(qc), stored() !== null]).toEqual([false, true])
})

// otto/mamoru#680: an approval that is found is added to the history of this visit, not to the lines of an earlier one.
test('the history of an earlier visit is not what a found approval is added to', async () => {
  keepAccount(visited(), KEY, lastLines)
  const { qc } = next()
  // Also where a reading counts as fresh for a while.
  qc.setDefaultOptions({ queries: { staleTime: Infinity } })
  const mine = op(5, { prepareId: 'p_5a7e' } as never)
  const api = { ops: async () => ({ ops: ops(4) }), approval: async () => ({ state: 'sent', prepareId: 'p_5a7e', op: mine }) } as never
  const lost = new ApiRequestError(504, { error: 'x', code: 'SEND_UNKNOWN' })
  await approveOnce({ api, qc, what: { id: 'p_5a7e', accountKey: KEY, kind: 'transfer' }, sign: async () => 0, send: () => Promise.reject(lost) })
  expect(qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(KEY))!.ops.map((o) => o.opId)).toEqual([...ops(4), mine].map((o) => o.opId))
})
