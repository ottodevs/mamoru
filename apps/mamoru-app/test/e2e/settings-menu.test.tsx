import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { TopNav } from '../../src/web/components/nav.tsx'
import { LockedCard, runUnlock, HIDDEN_SETTINGS_SECTIONS, SettingsCard, SETTINGS_SECTIONS, settingsCopy } from '../../src/web/components/settings-menu.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { clearLock, clearLockHeld, credentialAccepted, foreignLockChange, onForeignLockChange, resumeLockChange, LOCK_KEY, lockAccount, lockGate, readLock, unlockOutcome, type LockRecord, type LockStore, type Mutex } from '../../src/web/lib/lock.ts'
import { CredentialRefused } from '../../src/web/lib/signin.ts'
import { afterForeignLockChange } from '../../src/web/routes/root.tsx'
import { applyPreferences, DEFAULT_PREFERENCES, LANGUAGES, readPreferences, THEMES } from '../../src/web/lib/preferences.ts'
import { afterSignOut, noSessionToEnd } from '../../src/web/lib/use-log-out.ts'
import { ApiRequestError } from '../../src/web/api/client.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

// otto/mamoru#545: SETTINGS in place of LOG OUT behind the /ops flag settings_menu; Lock and Version (Language and Theme hidden until they work).

/** A Storage over a Map: what a page reload reads back is what was written before it. */
function memoryStore(backing = new Map<string, string>()): LockStore & { backing: Map<string, string> } {
  return {
    backing,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => void backing.set(k, String(v)),
    removeItem: (k) => void backing.delete(k),
  }
}

const OTHER = 'base:0x0000000000000000000000000000000000000bad'
const rec = (accountKey: string, id: string): LockRecord => ({ accountKey, at: 0, id })

/** A one-at-a-time mutex like navigator.locks.request (exclusive). */
function fakeMutex(): Mutex {
  let tail: Promise<unknown> = Promise.resolve()
  return <T,>(fn: () => Promise<T>) => {
    const run = tail.then(fn, fn)
    tail = run.catch(() => undefined)
    return run
  }
}

async function locked(s: LockStore, accountKey = FIXTURE_ACCOUNT_KEY, id = 'id-1') {
  expect(await lockAccount(accountKey, () => s, fakeMutex(), () => 1_000, () => id)).toBe(true)
  return readLock(() => s)!
}

describe('lock state', () => {
  test('no record: not locked', () => {
    const s = memoryStore()
    expect(readLock(() => s)).toBeNull()
    expect(lockGate(readLock(() => s), { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('open')
  })

  test('lock holds the account key and a fresh id, and survives a reload (a new reader of the same storage)', async () => {
    const backing = new Map<string, string>()
    await locked(memoryStore(backing))
    expect(JSON.parse(backing.get(LOCK_KEY) ?? '{}')).toEqual({ accountKey: FIXTURE_ACCOUNT_KEY, at: 1_000, id: 'id-1' })
    const afterReload = readLock(() => memoryStore(backing))
    expect(afterReload).toEqual({ accountKey: FIXTURE_ACCOUNT_KEY, at: 1_000, id: 'id-1' })
    expect(lockGate(afterReload, { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('locked')
  })

  test('two locks get two ids', async () => {
    const s = memoryStore()
    await lockAccount(FIXTURE_ACCOUNT_KEY, () => s, null)
    const a = readLock(() => s)?.id
    await lockAccount(FIXTURE_ACCOUNT_KEY, () => s, null)
    expect(readLock(() => s)?.id).not.toBe(a)
  })

  test('fail-closed gate: pending paints nothing; with a lock everything else is the locked screen, no session included', () => {
    const lock = rec(FIXTURE_ACCOUNT_KEY, 'x')
    expect(lockGate(lock, undefined)).toBe('pending')
    expect(lockGate(lock, { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('locked')
    expect(lockGate(lock, { accountKey: OTHER })).toBe('locked')
    expect(lockGate(lock, {})).toBe('locked')
    expect(lockGate(lock, 'error')).toBe('locked')
    expect(lockGate(lock, null)).toBe('locked')
  })

  test('R2-4: an empty or malformed stored value is an unreadable lock, which no passkey unlocks', () => {
    for (const raw of ['', '{not json', 'null', '42', '"x"', '{}']) {
      const lock = readLock(() => memoryStore(new Map([[LOCK_KEY, raw]])))
      expect(lock).toEqual({ accountKey: '', at: 0, id: '' })
      expect(lockGate(lock, { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('locked')
      expect(unlockOutcome(lock!.accountKey, FIXTURE_ACCOUNT_KEY)).toBe('other')
    }
  })

  test('R2-5: a record without an id (no legacy form) is unreadable, and an unlock does not even ask', async () => {
    const s = memoryStore(new Map([[LOCK_KEY, JSON.stringify({ accountKey: FIXTURE_ACCOUNT_KEY, at: 1 })]]))
    const lock = readLock(() => s)!
    expect(lock).toEqual({ accountKey: '', at: 0, id: '' })
    let asked = false
    const r = await runUnlock(lock, { known: undefined, store: () => s, mutex: fakeMutex(), signIn: async () => ((asked = true), session(FIXTURE_ACCOUNT_KEY)), signOut: async () => {} })
    expect(r).toBe('no-mutex')
    expect(asked).toBe(false)
    expect(readLock(() => s)).not.toBeNull()
  })

  test('blocked storage: lock reports it did not hold', async () => {
    expect(await lockAccount(FIXTURE_ACCOUNT_KEY, () => null, null)).toBe(false)
    const throwing: LockStore = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded') }, removeItem: () => {} }
    expect(await lockAccount(FIXTURE_ACCOUNT_KEY, () => throwing, null)).toBe(false)
  })

  test('only a sign-in to the locked account unlocks', () => {
    expect(unlockOutcome(FIXTURE_ACCOUNT_KEY, FIXTURE_ACCOUNT_KEY)).toBe('unlocked')
    expect(unlockOutcome(FIXTURE_ACCOUNT_KEY, OTHER)).toBe('other')
    expect(unlockOutcome(FIXTURE_ACCOUNT_KEY, undefined)).toBe('other')
  })

  test('clearLock (log out) drops whatever lock there is', async () => {
    const s = memoryStore()
    await locked(s)
    await clearLock(() => s, null)
    expect(readLock(() => s)).toBeNull()
  })

  test('logging out clears the lock, after the session is gone and before the sign-in card', async () => {
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.session, fixtureSession)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    const order: string[] = []
    await afterSignOut(
      qc,
      async () => void order.push(`signin:${qc.getQueryData(queryKeys.session) === null ? 'no-session' : 'session'}`),
      () => order.push('unlock'),
    )
    expect(order).toEqual(['unlock', 'signin:no-session'])
    expect(qc.getQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY))).toBeUndefined()
  })
})

const session = (accountKey: string): SessionView => ({ ...fixtureSession, accountKey })

describe('unlock', () => {
  test('a known credential that is not the locked account\'s is refused before anything is sent', async () => {
    const s = memoryStore()
    const lock = await locked(s)
    let sent = false
    let signedOut = false
    const run = runUnlock(lock, {
      known: 'cred-A',
      store: () => s,
      mutex: fakeMutex(),
      signIn: async (accept) => {
        if (!accept('cred-B')) throw new CredentialRefused('refused')
        sent = true
        return session(OTHER)
      },
      signOut: async () => void (signedOut = true),
    })
    await expect(run).rejects.toBeInstanceOf(CredentialRefused)
    expect(sent).toBe(false)
    expect(signedOut).toBe(false)
    expect(readLock(() => s)?.id).toBe(lock.id)
    expect(credentialAccepted('cred-A', 'cred-A')).toBe(true)
    expect(credentialAccepted(undefined, 'cred-B')).toBe(true)
  })

  test('another account answered (credential unknown): the lock stays through the sign-out, and the gate stays locked meanwhile', async () => {
    const s = memoryStore()
    const lock = await locked(s)
    const seen: { gate: string | null } = { gate: null }
    const r = await runUnlock(lock, {
      known: undefined,
      store: () => s,
      mutex: fakeMutex(),
      signIn: async () => session(OTHER),
      signOut: async () => void (seen.gate = lockGate(readLock(() => s), session(OTHER))),
    })
    expect(r).toBe('other-signed-out')
    expect(seen.gate).toBe('locked')
  })

  test('a failed sign-out of the other account keeps the lock and reports it', async () => {
    const s = memoryStore()
    const lock = await locked(s)
    const r = await runUnlock(lock, { known: undefined, store: () => s, mutex: fakeMutex(), signIn: async () => session(OTHER), signOut: async () => Promise.reject(new Error('503')) })
    expect(r).toBe('other-sign-out-failed')
    expect(readLock(() => s)?.id).toBe(lock.id)
  })

  test('a sign-in to the locked account replaces every cached read with that session, then unlocks', async () => {
    const s = memoryStore()
    const lock = await locked(s)
    const order: string[] = []
    const r = await runUnlock(lock, {
      known: undefined,
      store: () => s,
      mutex: fakeMutex(),
      signIn: async () => session(FIXTURE_ACCOUNT_KEY),
      signOut: async () => {},
      beforeClear: () => void order.push(`reset:${readLock(() => s) ? 'still-locked' : 'unlocked'}`),
    })
    expect(r).toBe('unlocked')
    expect(order).toEqual(['reset:still-locked'])
    expect(readLock(() => s)).toBeNull()
  })

  test('R2-1/2: the id is taken when the unlock starts; a lock replaced before the answer stays (stale answer)', async () => {
    const s = memoryStore()
    const mutex = fakeMutex()
    const old = await locked(s, FIXTURE_ACCOUNT_KEY, 'old')
    // Another tab replaced the lock after this tab captured `old` and before its unlock got the mutex.
    await lockAccount(FIXTURE_ACCOUNT_KEY, () => s, mutex, Date.now, () => 'new')
    let asked = false
    const r = await runUnlock(old, { known: undefined, store: () => s, mutex, signIn: async () => ((asked = true), session(FIXTURE_ACCOUNT_KEY)), signOut: async () => {} })
    expect(r).toBe('superseded')
    expect(asked).toBe(false)
    expect(readLock(() => s)?.id).toBe('new')
  })

  test('R2-1/2: a lock written during an unlock waits for it (mutex), so the unlock cannot delete it', async () => {
    const s = memoryStore()
    const mutex = fakeMutex()
    const lock = await locked(s, FIXTURE_ACCOUNT_KEY, 'old')
    let answer!: (v: SessionView) => void
    const run = runUnlock(lock, { known: undefined, store: () => s, mutex, signIn: () => new Promise((res) => (answer = res)), signOut: async () => {} })
    await Promise.resolve()
    const relock = lockAccount(FIXTURE_ACCOUNT_KEY, () => s, mutex, Date.now, () => 'new')
    answer(session(FIXTURE_ACCOUNT_KEY))
    expect(await run).toBe('unlocked')
    expect(await relock).toBe(true)
    expect(readLock(() => s)?.id).toBe('new')
  })

  test('R2-1/2: two tabs unlocking at once: the second does not ask once the first unlocked', async () => {
    const s = memoryStore()
    const mutex = fakeMutex()
    const lock = await locked(s)
    const asked: string[] = []
    const a = runUnlock(lock, { known: undefined, store: () => s, mutex, signIn: async () => (asked.push('A'), session(FIXTURE_ACCOUNT_KEY)), signOut: async () => {} })
    const b = runUnlock(lock, { known: undefined, store: () => s, mutex, signIn: async () => (asked.push('B'), session(OTHER)), signOut: async () => {} })
    expect(await a).toBe('unlocked')
    expect(await b).toBe('superseded')
    expect(asked).toEqual(['A'])
  })

  test('R2-1/2: no Web Locks in this browser: nothing is asked or cleared (only Log out ends it)', async () => {
    const s = memoryStore()
    const lock = await locked(s)
    let asked = false
    const r = await runUnlock(lock, { known: undefined, store: () => s, mutex: null, signIn: async () => ((asked = true), session(FIXTURE_ACCOUNT_KEY)), signOut: async () => {} })
    expect(r).toBe('no-mutex')
    expect(asked).toBe(false)
    expect(readLock(() => s)?.id).toBe(lock.id)
    expect(clearLockHeld('nope', () => s)).toBe(false)
  })
})

describe('another tab (review round 1, P1-2)', () => {
  test('storage events: set = locked, removed or storage cleared = unlocked, other keys ignored', () => {
    expect(foreignLockChange({ key: LOCK_KEY, oldValue: null, newValue: '{}' })).toBe('locked')
    expect(foreignLockChange({ key: LOCK_KEY, oldValue: '{}', newValue: null })).toBe('unlocked')
    expect(foreignLockChange({ key: null, oldValue: null, newValue: null })).toBe('unlocked')
    expect(foreignLockChange({ key: 'mamoru:pref:theme', oldValue: null, newValue: 'light' })).toBeNull()
  })

  test('lock dropped in another tab (its log out): this tab forgets its cached session and account reads and reads the session again', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, fixtureSession)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    await afterForeignLockChange(qc, 'unlocked')
    expect(qc.getQueryData(queryKeys.session)).toBeUndefined()
    expect(qc.getQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY))).toBeUndefined()
    expect(qc.getQueryData<unknown>(queryKeys.config)).toEqual(fixtureConfig)
  })

  test('lock set in another tab: this tab drops its account reads', async () => {
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.session, fixtureSession)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    await afterForeignLockChange(qc, 'locked')
    expect(qc.getQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY))).toBeUndefined()
    expect(qc.getQueryData<unknown>(queryKeys.session)).toEqual(fixtureSession)
  })
})

describe('preferences', () => {
  test('only what exists: English, and Light (no dark tokens yet)', () => {
    expect(LANGUAGES.map((l) => l.code)).toEqual(['en'])
    expect(THEMES.map((t) => t.id)).toEqual(['light'])
  })
  test('unknown or missing values fall back to the default', () => {
    const s = memoryStore(new Map([['mamoru:pref:language', 'xx'], ['mamoru:pref:theme', 'dark']]))
    expect(readPreferences(() => s)).toEqual(DEFAULT_PREFERENCES)
    expect(readPreferences(() => null)).toEqual(DEFAULT_PREFERENCES)
  })
  test('applied on <html> as lang and data-theme', () => {
    const root = { lang: '', dataset: {} as Record<string, string> } as unknown as HTMLElement
    applyPreferences({ language: 'en', theme: 'light' }, root)
    expect(root.lang).toBe('en')
    expect(root.dataset.theme).toBe('light')
  })
})

async function nav(session: SessionView) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  const router = createRouter({ routeTree: createRootRoute({ component: () => <TopNav /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('top bar', () => {
  test('flag off: LOG OUT exactly as before, no SETTINGS', async () => {
    const { html } = await nav(fixtureSession)
    expect(html).toContain('data-testid="log-out"')
    expect(html).not.toContain('settings-button')
  })
  test('flag on: SETTINGS in its place', async () => {
    const { html, text } = await nav({ ...fixtureSession, settingsMenu: true })
    expect(html).toContain('data-testid="settings-button"')
    expect(text).toContain('Settings')
    expect(html).not.toContain('data-testid="log-out"')
  })
})

async function card(canLock: boolean) {
  const qc = new QueryClient()
  const router = createRouter({ routeTree: createRootRoute({ component: () => <SettingsCard id="s" accountKey={FIXTURE_ACCOUNT_KEY} canLock={canLock} onClose={() => {}} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('settings card', () => {
  test('Version from one list, then Lock and Log out; Language and Theme hidden until they work (Ot and Rowan, 7 Dec)', async () => {
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toEqual(['version'])
    expect(HIDDEN_SETTINGS_SECTIONS.map((s) => s.id)).toEqual(['language', 'theme'])
    const { html, text } = await card(true)
    expect(html).toContain('settings-version-section')
    for (const id of ['language', 'theme']) expect(html).not.toContain(`settings-${id}`)
    expect(text).not.toContain(settingsCopy.language)
    expect(text).not.toContain(settingsCopy.theme)
    expect(text).not.toContain(settingsCopy.themeNote)
    expect(html).toContain('data-testid="settings-version"')
    expect(text).toContain('dev')
    expect(html).toContain('data-testid="settings-lock"')
    expect(html).toContain('data-testid="log-out"')
  })
  test('an /ops read-only view cannot lock', async () => {
    const { html } = await card(false)
    expect(html).not.toContain('settings-lock')
    expect(html).toContain('data-testid="log-out"')
  })
})

describe('locked screen', () => {
  test('unlock and log out, and nothing of the account', () => {
    const { text, html } = render(<LockedCard busy={false} problem={null} onUnlock={() => {}} onLogOut={() => {}} loggingOut={false} />)
    expect(text).toContain(settingsCopy.lockedTitle)
    expect(html).toContain('data-testid="unlock"')
    expect(html).toContain('data-testid="locked-log-out"')
    expect(html.toLowerCase()).not.toContain(FIXTURE_ADDRESS.toLowerCase())
    expect(text).not.toContain('USDC')
  })
  test('a cancelled passkey keeps it locked and says so', () => {
    const { html } = render(<LockedCard busy={false} problem={{ kind: 'cancelled', message: 'No passkey was used.' }} onUnlock={() => {}} onLogOut={() => {}} loggingOut={false} />)
    expect(html).toContain('unlock-cancelled')
    expect(html).toContain('data-testid="unlock"')
  })
})

describe('the app behind the lock', () => {
  const store = memoryStore()
  beforeEach(() => {
    store.backing.clear()
    ;(globalThis as { localStorage?: unknown }).localStorage = store
  })
  afterEach(() => {
    delete (globalThis as { localStorage?: unknown }).localStorage
  })

  async function page(session: SessionView | null, sessionError = false) {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, session)
    qc.setQueryData(queryKeys.pools, poolsResponse)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
    qc.setQueryData(queryKeys.stats, fixtureStats)
    // A background refetch that failed: TanStack keeps the earlier answer next to the error.
    if (sessionError) qc.getQueryCache().find({ queryKey: queryKeys.session })?.setState({ status: 'error', error: new Error('503') })
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    return render(
      <ApiContext.Provider value={fixtureClient}>
        <QueryClientProvider client={qc}>
          <RouterProvider router={router} />
        </QueryClientProvider>
      </ApiContext.Provider>,
    )
  }

  const flagged: SessionView = { ...fixtureSession, recoverySaved: true, address: FIXTURE_ADDRESS, settingsMenu: true }

  test('locked for the signed-in account: only the locked screen', async () => {
    await lockAccount(FIXTURE_ACCOUNT_KEY, undefined, null)
    const { html, text } = await page(flagged)
    expect(html).toContain('data-testid="locked"')
    expect(html).not.toContain('data-testid="tab-head"')
    expect(html).not.toContain('settings-button')
    expect(html.toLowerCase()).not.toContain(FIXTURE_ADDRESS.toLowerCase())
    expect(text).not.toContain('Portfolio')
  })
  test('not locked: the app as usual', async () => {
    const { html } = await page(flagged)
    expect(html).not.toContain('data-testid="locked"')
    expect(html).toContain('settings-button')
  })
  test('P1-3: flag turned off after locking: the lock still holds (the flag only offers Settings)', async () => {
    await lockAccount(FIXTURE_ACCOUNT_KEY, undefined, null)
    const { html } = await page({ ...flagged, settingsMenu: undefined })
    expect(html).toContain('data-testid="locked"')
    expect(html).not.toContain('data-testid="tab-head"')
  })
  test('P1-1: a lock with another account\'s session (a wrong passkey before its sign-out): locked screen, nothing of either', async () => {
    await lockAccount(OTHER, undefined, null)
    const { html } = await page(flagged)
    expect(html).toContain('data-testid="locked"')
    expect(html).not.toContain('data-testid="tab-head"')
  })
  test('R2-3: a session read in error keeps the gate closed, even with an earlier answer (null or an account) cached', async () => {
    await lockAccount(FIXTURE_ACCOUNT_KEY, undefined, null)
    for (const cached of [null, flagged]) {
      const { html } = await page(cached, true)
      expect(html).toContain('data-testid="locked"')
      expect(html).not.toContain('data-testid="tab-head"')
    }
  })
  test('a lock and no session (expired): the locked screen, not the sign-in card (its unlock is the sign-in, with its checks)', async () => {
    await lockAccount(FIXTURE_ACCOUNT_KEY, undefined, null)
    const { html } = await page(null)
    expect(html).toContain('data-testid="locked"')
    expect(html).not.toContain('data-testid="signin"')
  })
  test('flag off and no lock: the app exactly as before', async () => {
    const { html } = await page({ ...flagged, settingsMenu: undefined })
    expect(html).not.toContain('data-testid="locked"')
    expect(html).toContain('data-testid="log-out"')
  })
})

describe('final gate: back/forward cache and shown again', () => {
  test('resume compares the stored lock with the last one seen', () => {
    expect(resumeLockChange(null, null)).toBeNull()
    expect(resumeLockChange('a', 'a')).toBeNull()
    expect(resumeLockChange(null, 'a')).toBe('locked')
    expect(resumeLockChange('a', 'b')).toBe('locked')
    expect(resumeLockChange('a', null)).toBe('unlocked')
  })

  test('a lock written while the page was frozen (no storage event) is caught on pageshow and on visibilitychange', () => {
    const g = globalThis as Record<string, unknown>
    const store = memoryStore()
    const doc = Object.assign(new EventTarget(), { visibilityState: 'hidden' })
    g.window = new EventTarget()
    g.document = doc
    g.localStorage = store
    try {
      const seen: string[] = []
      const off = onForeignLockChange((c) => seen.push(c))
      // Another tab locks while this page sits in the bfcache: its storage event never arrives.
      store.setItem(LOCK_KEY, JSON.stringify({ accountKey: FIXTURE_ACCOUNT_KEY, at: 1, id: 'x' }))
      ;(g.window as EventTarget).dispatchEvent(Object.assign(new Event('pageshow'), { persisted: false }))
      expect(seen).toEqual([]) // an ordinary load is not a resume
      ;(g.window as EventTarget).dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
      expect(seen).toEqual(['locked'])
      // Unlocked elsewhere while hidden; seen on becoming visible.
      store.removeItem(LOCK_KEY)
      doc.dispatchEvent(new Event('visibilitychange'))
      expect(seen).toEqual(['locked']) // still hidden
      doc.visibilityState = 'visible'
      doc.dispatchEvent(new Event('visibilitychange'))
      expect(seen).toEqual(['locked', 'unlocked'])
      off()
    } finally {
      delete g.window
      delete g.document
      delete g.localStorage
    }
  })

  test('on such a resume with a lock, this tab drops its cached account reads', async () => {
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.session, fixtureSession)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    await afterForeignLockChange(qc, resumeLockChange(null, '{"accountKey":"k","id":"x"}')!)
    expect(qc.getQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY))).toBeUndefined()
  })
})

describe('final gate: Log out from the locked screen when there is no session', () => {
  test('a failed sign-out with no session to end still signs the device out; any other failure with a session keeps the lock', () => {
    expect(noSessionToEnd(new ApiRequestError(401, { error: 'no session', code: 'AUTH' }), fixtureSession)).toBe(true)
    expect(noSessionToEnd(new Error('network'), null)).toBe(true)
    expect(noSessionToEnd(new Error('network'), fixtureSession)).toBe(false)
    expect(noSessionToEnd(new ApiRequestError(503, { error: 'down', code: 'X' }), fixtureSession)).toBe(false)
  })
  test('the fallback clears the lock and the cache and shows signed out', async () => {
    const s = memoryStore()
    await locked(s)
    const qc = new QueryClient()
    qc.setQueryData(queryKeys.session, null)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    let signin = false
    await afterSignOut(qc, async () => void (signin = true), () => clearLock(() => s, null))
    expect(readLock(() => s)).toBeNull()
    expect(qc.getQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY))).toBeUndefined()
    expect(signin).toBe(true)
  })
})
