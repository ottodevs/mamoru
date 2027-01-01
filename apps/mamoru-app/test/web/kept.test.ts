import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { FundingView, OpView, SessionView } from '@mamoru/domain'
import { QueryClient } from '@tanstack/react-query'
import { queryKeys, vsIdleShown, vsIdleOldSince } from '../../src/web/api/queries.ts'
import { lockNow } from '../../src/web/components/settings-menu.tsx'
import { vsIdleFixture } from '../../src/web/fixtures/client.ts'
import { historyRows, lastLines } from '../../src/web/lib/history.ts'
import { forgetKept, fromKept, hasKept, KEEP_MS, keepAccount, KEPT_KEY, keptShown, onKeptGone, openKept, settleKept } from '../../src/web/lib/kept.ts'
import { LOCK_KEY } from '../../src/web/lib/lock.ts'
import { historyBefore } from '../../src/web/lib/lost-answer.ts'
import { afterSignOut } from '../../src/web/lib/use-log-out.ts'
import { afterForeignLockChange } from '../../src/web/routes/root.tsx'

// otto/mamoru#682: what the browser keeps between two visits, what it never does, and when it goes.

const VS = vsIdleFixture()
const KEY = 'acct_5a7e'
const SAFE = `0x${'5a7e'.repeat(10)}` as const
const T0 = Date.parse('2027-01-01T10:00:00Z')

const fake = () => {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, String(v)), removeItem: (k: string) => void m.delete(k), clear: () => m.clear(), key: () => null, length: 0 } as Storage
}
const real = { local: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'), session: Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage') }
const put = (name: 'localStorage' | 'sessionStorage', value: Storage | undefined, was?: PropertyDescriptor) =>
  value ? Object.defineProperty(globalThis, name, { value, configurable: true, writable: true }) : was ? Object.defineProperty(globalThis, name, was) : Reflect.deleteProperty(globalThis, name)
beforeEach(() => {
  put('localStorage', fake())
  put('sessionStorage', fake())
  // Nothing kept: this visit's reads are its own.
  openKept(new QueryClient())
})
afterEach(() => {
  forgetKept()
  put('localStorage', undefined, real.local)
  put('sessionStorage', undefined, real.session)
})

const session = (over: Partial<SessionView> = {}): SessionView => ({ userId: 'u_5a7e', email: 'somebody@example.com', accountKey: KEY, address: SAFE, passkeyRef: 'ref-5a7e', strategies: true, sleeves: [{ accountKey: KEY, chainId: 8453, chain: 'Base', address: SAFE }], ...over })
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

  test('the first read of this visit ends it: from then on nothing is of an earlier one', () => {
    keepAccount(visited(), KEY, lastLines)
    const { qc } = next()
    qc.setQueryData(queryKeys.funding(KEY), funding({ usdc: '1' }), { updatedAt: T0 + 61_000 })
    expect(fromKept('funding', qc.getQueryState(queryKeys.funding(KEY))!.dataUpdatedAt)).toBe(false)
    expect(fromKept('funding', 0)).toBe(false)
  })

  test('it holds no address of the account, no email, no user id and no passkey', () => {
    keepAccount(visited({ funding: funding({ remote: { chainId: 143, address: SAFE, ready: true } } as never), ops: [op(1, { to: null } as never)] }), KEY, lastLines)
    for (const secret of ['5a7e5a7e', 'example.com', 'u_5a7e', 'ref-5a7e']) expect([secret, stored()!.includes(secret)]).toEqual([secret, false])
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

describe('what is not kept', () => {
  const none: [string, () => QueryClient][] = [
    ['an operator looking at the account', () => visited({ session: session({ readOnly: true }) })],
    ['no session', () => visited({ session: null })],
    ['another account than the one on screen', () => visited({ session: session({ accountKey: 'acct_other' }) })],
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
      const say = (key: string | null = KEPT_KEY) => (win.dispatchEvent(Object.assign(new Event('storage'), { key })), heard)
      kept()
      expect(say()).toBe(0)
      forgetKept()
      expect([say('something else'), say()]).toEqual([0, 1])
      localStorage.setItem(KEPT_KEY, JSON.stringify({ v: 1, accountKey: 'acct_other' }))
      expect(say()).toBe(2)
      localStorage.setItem(LOCK_KEY, 'anything')
      expect(say()).toBe(2)
      localStorage.removeItem(LOCK_KEY)
      mine = undefined
      expect(say()).toBe(2)
      stop()
      mine = KEY
      expect(say()).toBe(2)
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

  test('with an opening that broke before it reached the screen', () => {
    kept()
    expect(next().painted).toBe(true)
    expect([next().painted, stored()]).toEqual([false, null])
    kept()
    expect(next().painted).toBe(true)
    keptShown()
    expect(next().painted).toBe(true)
  })

  test('a copy that does not read, of another shape or of two accounts opens nothing', () => {
    kept()
    const good = JSON.parse(stored()!)
    for (const bad of ['{', 'null', '[]', JSON.stringify({ ...good, v: 0 }), JSON.stringify({ ...good, accountKey: 'acct_other' }), JSON.stringify({ ...good, session: undefined }), JSON.stringify({ ...good, funding: { data: {} } })]) {
      localStorage.setItem(KEPT_KEY, bad)
      expect([bad.slice(0, 20), next().painted]).toEqual([bad.slice(0, 20), false])
    }
  })

  test('blocked storage changes nothing', () => {
    put('localStorage', { ...fake(), getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') }, removeItem: () => { throw new Error('blocked') } } as Storage)
    expect(() => (kept(), forgetKept(), settleKept(null))).not.toThrow()
    expect(next().painted).toBe(false)
  })
})

// otto/mamoru#680: what was there before an approval tells it from an older one of the same amount to the same address.
test('the history of an earlier visit is not what was there before an approval of this one', async () => {
  keepAccount(visited(), KEY, lastLines)
  const { qc } = next()
  expect(qc.getQueryData<{ ops: OpView[] }>(queryKeys.ops(KEY))!.ops).toHaveLength(3)
  // Since then, from another device, there was a fourth.
  const api = { ops: async () => ({ ops: ops(4) }) } as never
  expect(await historyBefore(api, qc, KEY)()).toEqual({ after: 4 })
})
