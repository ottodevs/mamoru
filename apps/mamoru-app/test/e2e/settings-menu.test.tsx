import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { TopNav } from '../../src/web/components/nav.tsx'
import { LockedCard, runUnlock, SettingsCard, SETTINGS_SECTIONS, settingsCopy } from '../../src/web/components/settings-menu.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { clearLock, clearLockIf, credentialAccepted, foreignLockChange, LOCK_KEY, lockAccount, lockGate, readLock, unlockOutcome, type LockRecord, type LockStore } from '../../src/web/lib/lock.ts'
import { CredentialRefused } from '../../src/web/lib/signin.ts'
import { afterForeignLockChange } from '../../src/web/routes/root.tsx'
import { applyPreferences, DEFAULT_PREFERENCES, LANGUAGES, readPreferences, THEMES } from '../../src/web/lib/preferences.ts'
import { afterSignOut } from '../../src/web/lib/use-log-out.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

// otto/mamoru#545: SETTINGS in place of LOG OUT behind the /ops flag settings_menu; Lock, Language, Theme, Version.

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

describe('lock state', () => {
  test('no record: not locked', () => {
    const s = memoryStore()
    expect(readLock(() => s)).toBeNull()
    expect(lockGate(readLock(() => s), { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('open')
  })

  test('lock holds the account key and a fresh id, and survives a reload (a new reader of the same storage)', () => {
    const backing = new Map<string, string>()
    expect(lockAccount(FIXTURE_ACCOUNT_KEY, () => memoryStore(backing), () => 1_000, () => 'id-1')).toBe(true)
    expect(JSON.parse(backing.get(LOCK_KEY) ?? '{}')).toEqual({ accountKey: FIXTURE_ACCOUNT_KEY, at: 1_000, id: 'id-1' })
    const afterReload = readLock(() => memoryStore(backing))
    expect(afterReload).toEqual({ accountKey: FIXTURE_ACCOUNT_KEY, at: 1_000, id: 'id-1' })
    expect(lockGate(afterReload, { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('locked')
  })

  test('two locks get two ids', () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    const a = readLock(() => s)?.id
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    expect(readLock(() => s)?.id).not.toBe(a)
  })

  test('fail-closed gate: pending paints nothing; any session or a failed read is locked; only no session is open', () => {
    const lock = rec(FIXTURE_ACCOUNT_KEY, 'x')
    expect(lockGate(lock, undefined)).toBe('pending')
    expect(lockGate(lock, { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('locked')
    expect(lockGate(lock, { accountKey: OTHER })).toBe('locked')
    expect(lockGate(lock, {})).toBe('locked')
    expect(lockGate(lock, 'error')).toBe('locked')
    expect(lockGate(lock, null)).toBe('open')
  })

  test('a record that does not parse is still a lock (of no known account), which no passkey unlocks', () => {
    const s = memoryStore(new Map([[LOCK_KEY, '{not json']]))
    const lock = readLock(() => s)
    expect(lock).not.toBeNull()
    expect(lockGate(lock, { accountKey: FIXTURE_ACCOUNT_KEY })).toBe('locked')
    expect(unlockOutcome(lock!.accountKey, FIXTURE_ACCOUNT_KEY)).toBe('other')
  })

  test('blocked storage: lock reports it did not hold', () => {
    expect(lockAccount(FIXTURE_ACCOUNT_KEY, () => null)).toBe(false)
    const throwing: LockStore = { getItem: () => null, setItem: () => { throw new Error('QuotaExceeded') }, removeItem: () => {} }
    expect(lockAccount(FIXTURE_ACCOUNT_KEY, () => throwing)).toBe(false)
  })

  test('only a sign-in to the locked account unlocks', () => {
    expect(unlockOutcome(FIXTURE_ACCOUNT_KEY, FIXTURE_ACCOUNT_KEY)).toBe('unlocked')
    expect(unlockOutcome(FIXTURE_ACCOUNT_KEY, OTHER)).toBe('other')
    expect(unlockOutcome(FIXTURE_ACCOUNT_KEY, undefined)).toBe('other')
  })

  test('clearLock (log out) drops whatever lock there is', () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    clearLock(() => s)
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

describe('unlock (review round 1)', () => {
  test('P1-1: a known credential that is not the locked account\'s is refused before anything is sent', async () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    const lock = readLock(() => s)!
    let sent = false
    let signedOut = false
    const run = runUnlock(lock, {
      known: 'cred-A',
      store: () => s,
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

  test('P1-1: another account answered (credential unknown): the lock stays through the sign-out, and the gate stays locked meanwhile', async () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    const lock = readLock(() => s)!
    const seen: { gate: string | null } = { gate: null }
    const r = await runUnlock(lock, {
      known: undefined,
      store: () => s,
      signIn: async () => session(OTHER),
      // A reload here reads the other account's session: the persisted lock must still lock it.
      signOut: async () => void (seen.gate = lockGate(readLock(() => s), session(OTHER))),
    })
    expect(r).toBe('other-signed-out')
    expect(seen.gate).toBe('locked')
  })

  test('P1-1: a failed sign-out of the other account keeps the lock and reports it', async () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    const lock = readLock(() => s)!
    const r = await runUnlock(lock, { known: undefined, store: () => s, signIn: async () => session(OTHER), signOut: async () => Promise.reject(new Error('503')) })
    expect(r).toBe('other-sign-out-failed')
    expect(readLock(() => s)?.id).toBe(lock.id)
    expect(lockGate(readLock(() => s), session(OTHER))).toBe('locked')
  })

  test('P1-4: a late unlock answer clears only the lock it started on, never a newer one', async () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s, Date.now, () => 'old')
    const old = readLock(() => s)!
    let answer!: (v: SessionView) => void
    const run = runUnlock(old, { known: undefined, store: () => s, signIn: () => new Promise((res) => (answer = res)), signOut: async () => {} })
    // Meanwhile another tab unlocked and locked again.
    clearLock(() => s)
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s, Date.now, () => 'new')
    answer(session(FIXTURE_ACCOUNT_KEY))
    expect(await run).toBe('superseded')
    expect(readLock(() => s)?.id).toBe('new')
    expect(clearLockIf('old', () => s)).toBe(false)
    expect(clearLockIf('new', () => s)).toBe(true)
  })

  test('a sign-in to the locked account unlocks it', async () => {
    const s = memoryStore()
    lockAccount(FIXTURE_ACCOUNT_KEY, () => s)
    const r = await runUnlock(readLock(() => s)!, { known: undefined, store: () => s, signIn: async () => session(FIXTURE_ACCOUNT_KEY), signOut: async () => {} })
    expect(r).toBe('unlocked')
    expect(readLock(() => s)).toBeNull()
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
  test('Language, Theme, Version from one list, then Lock and Log out', async () => {
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toEqual(['language', 'theme', 'version'])
    const { html, text } = await card(true)
    for (const id of ['language', 'theme', 'version']) expect(html).toContain(`settings-${id}-section`)
    expect(html).toContain('data-testid="settings-language-en"')
    expect(html).toContain('data-testid="settings-theme-light"')
    expect(text).toContain(settingsCopy.themeNote)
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

  async function page(session: SessionView | null) {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, session)
    qc.setQueryData(queryKeys.pools, poolsResponse)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), fixtureFunding)
    qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: [] })
    qc.setQueryData(queryKeys.stats, fixtureStats)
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
    lockAccount(FIXTURE_ACCOUNT_KEY)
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
    lockAccount(FIXTURE_ACCOUNT_KEY)
    const { html } = await page({ ...flagged, settingsMenu: undefined })
    expect(html).toContain('data-testid="locked"')
    expect(html).not.toContain('data-testid="tab-head"')
  })
  test('P1-1: a lock with another account\'s session (a wrong passkey before its sign-out): locked screen, nothing of either', async () => {
    lockAccount(OTHER)
    const { html } = await page(flagged)
    expect(html).toContain('data-testid="locked"')
    expect(html).not.toContain('data-testid="tab-head"')
  })
  test('flag off and no lock: the app exactly as before', async () => {
    const { html } = await page({ ...flagged, settingsMenu: undefined })
    expect(html).not.toContain('data-testid="locked"')
    expect(html).toContain('data-testid="log-out"')
  })
})
