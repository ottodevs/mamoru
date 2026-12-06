import { describe, expect, test } from 'bun:test'
import type { AppConfig, SessionView } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { accountSecurity } from '@mamoru/account/security'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'
import { getAddress } from 'viem'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { SecurityGauge, SecurityPanelBody, securityCopy } from '../../src/web/components/account-security.tsx'
import { HowItWorks, howCopy } from '../../src/web/components/how-it-works.tsx'
import { KitBand, kitBandCopy } from '../../src/web/components/site-footer.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { afterSignOut } from '../../src/web/lib/use-log-out.ts'
import { kitCopyNew, kitCopyOn, kitCopyOf, useKitCopy } from '../../src/web/lib/kit-copy.ts'
import { signInCopy } from '../../src/web/lib/signin.ts'
import { AddMoneyPage } from '../../src/web/routes/add-money.tsx'
import { CreateAccount } from '../../src/web/routes/onboarding.tsx'
import { SignInCard } from '../../src/web/routes/signin.tsx'
import { render } from './render.ts'

// otto/mamoru#490: the recovery kit texts, behind the /ops flag recovery_kit_copy. OFF = the old constants, byte for byte,
// on every surface; ON = kitCopyNew. One test per surface and state, plus which data decides.

const noop = () => {}
const SAFE = getAddress(FIXTURE_ADDRESS)
const OFF = kitCopyOf(false)
const ON = kitCopyOf(true)

const cfg = (on: boolean): AppConfig => ({ ...fixtureConfig, ...(on ? { recoveryKitCopy: true as const } : {}) })
const ses = (on: boolean): SessionView => ({ ...fixtureSession, accountKey: FIXTURE_ACCOUNT_KEY, ...(on ? { recoveryKitCopy: true } : {}) })

/** Providers with the caches the app already holds: config, and the session (null = signed out). */
async function app(el: ReactElement, config: AppConfig, session: SessionView | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, config)
  qc.setQueryData(queryKeys.session, session)
  const router = createRouter({ routeTree: createRootRoute({ component: () => el }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

const status = (): GuardianStatusJson => ({
  state: 'deployed', chainId: 8453, safe: SAFE.toLowerCase(), owners: ['0x70997970c51812dc3a010c7d01b50e0d17dc79c8', '0x94a4f6affbd8975951142c3999aeab7ecee555c2'], threshold: '1', nonce: '7',
  moduleEnabled: true, guardians: ['0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc'], guardianThreshold: '1', recoveryNonce: '0', request: null, methods: { signing: 2, recovery: 1, ok: true },
})
const level2 = (kit: boolean) => {
  const s = accountSecurity(status(), kit)
  if (!s.known) throw new Error('unknown')
  return s
}
const panel = (kit: boolean) => <SecurityPanelBody sec={level2(kit)} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act wallets={[]} onChanged={noop} />

describe('which data decides', () => {
  test('signed out: the config (environment scope)', () => {
    expect(kitCopyOn({ recoveryKitCopy: true }, null)).toBe(true)
    expect(kitCopyOn({}, null)).toBe(false)
    expect(kitCopyOn(undefined, undefined)).toBe(false)
  })
  test('signed in: only the session decides, an environment scope in the config does not leak to the account', () => {
    expect(kitCopyOn({ recoveryKitCopy: true }, { accountKey: 'k' })).toBe(false)
    expect(kitCopyOn({ recoveryKitCopy: true }, { accountKey: 'k', recoveryKitCopy: true })).toBe(true)
    expect(kitCopyOn({}, { accountKey: 'k', recoveryKitCopy: true })).toBe(true)
  })
  test('the hook reads the caches: account A in scope, account B out, both under an environment scope', async () => {
    const band = (c: AppConfig, s: SessionView | null) => app(<AddMoneyPage />, c, s)
    expect((await band(cfg(true), ses(true))).text).toContain(kitCopyNew.note)
    expect((await band(cfg(true), ses(false))).text).not.toContain(kitCopyNew.note)
    expect((await band(cfg(false), ses(true))).text).toContain(kitCopyNew.note)
  })
})

describe('flag OFF: the old constants on every surface', () => {
  test('nothing overrides', () => expect(OFF).toEqual({}))
  test('Home band (the path Home takes: lead undefined)', () => {
    const { text } = render(<KitBand lead={OFF.bandLead} onSave={noop} busy={false} disabled={false} error={null} />)
    expect(text).toContain(kitBandCopy.lead)
    expect(text).toBe(render(<KitBand onSave={noop} busy={false} disabled={false} error={null} />).text)
  })
  test('onboarding: no kit note', () => {
    const { html } = render(<CreateAccount phase="idle" error={null} summary={null} onStart={noop} onSignIn={noop} kit={{ saved: false, pending: false, onSave: noop }} kitNote={OFF.note ?? ''} />)
    expect(html).not.toContain('kit-note')
  })
  test('sign-in: refused line, link, help line, link', () => {
    const { text } = render(<SignInCard busy={false} problem={{ kind: 'refused', message: 'x' }} remembered={false} onSignIn={noop} onRemembered={noop} onCreate={noop} kitCopy={OFF} />)
    for (const s of [signInCopy.refusedFunds, signInCopy.refusedLink, signInCopy.helpTitle, signInCopy.kitLink]) expect(text).toContain(s)
    expect(text).not.toContain(kitCopyNew.signInRefusedFunds!)
    expect(text).not.toContain(kitCopyNew.signInHelpTitle!)
  })
  test('How Mamoru works: step 4 as written', async () => {
    expect((await app(<HowItWorks />, cfg(false), null)).text).toContain(howCopy.steps[3]!.body)
  })
  test('Add capital: no kit note', async () => {
    expect((await app(<AddMoneyPage />, cfg(false), ses(false))).html).not.toContain('kit-note')
  })
  test('security panel: kit row and summary as written', async () => {
    const missing = (await app(panel(false), cfg(false), ses(false))).text
    expect(missing).toContain(securityCopy.kitMissing)
    expect(missing).toContain(securityCopy.why['no-kit'])
    expect((await app(panel(true), cfg(false), ses(false))).text).toContain(securityCopy.kitDone)
  })
  test('security gauge: summary as written', async () => {
    expect((await app(<SecurityGauge sec={level2(false)} />, cfg(false), ses(false))).text).toContain(securityCopy.why['no-kit'])
  })
})

describe('after sign-out', () => {
  function Card() {
    const kitCopy = useKitCopy()
    return <SignInCard busy={false} problem={{ kind: 'refused', message: 'x' }} remembered={false} onSignIn={noop} onRemembered={noop} onCreate={noop} kitCopy={kitCopy} />
  }
  test('an account with the flag ON signs out: the sign-in card shows the old text', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, cfg(false))
    qc.setQueryData(queryKeys.session, ses(true))
    const paint = () => render(<ApiContext.Provider value={fixtureClient}><QueryClientProvider client={qc}><Card /></QueryClientProvider></ApiContext.Provider>).text
    expect(paint()).toContain(kitCopyNew.signInRefusedFunds!)
    let to = false
    await afterSignOut(qc, async () => void (to = true), () => {})
    expect(to).toBe(true)
    expect(qc.getQueryData(queryKeys.session)).toBeNull()
    const after = paint()
    expect(after).toContain(signInCopy.refusedFunds)
    expect(after).toContain(signInCopy.helpTitle)
    expect(after).not.toContain(kitCopyNew.signInRefusedFunds!)
  })
})

describe('flag ON: the new texts on every surface', () => {
  test('Home band', () => {
    expect(render(<KitBand lead={ON.bandLead} onSave={noop} busy={false} disabled={false} error={null} />).text).toContain(kitCopyNew.bandLead!)
  })
  test('onboarding note', () => {
    const { text } = render(<CreateAccount phase="idle" error={null} summary={null} onStart={noop} onSignIn={noop} kit={{ saved: false, pending: false, onSave: noop }} kitNote={ON.note ?? ''} />)
    expect(text).toContain(kitCopyNew.note)
  })
  test('sign-in: all four strings', () => {
    const { text } = render(<SignInCard busy={false} problem={{ kind: 'refused', message: 'x' }} remembered={false} onSignIn={noop} onRemembered={noop} onCreate={noop} kitCopy={ON} />)
    for (const s of [kitCopyNew.signInRefusedFunds, kitCopyNew.signInRefusedLink, kitCopyNew.signInHelpTitle, kitCopyNew.signInKitLink]) expect(text).toContain(s!)
    expect(text).not.toContain(signInCopy.refusedFunds)
  })
  test('How Mamoru works (signed out, environment scope)', async () => {
    const { text } = await app(<HowItWorks />, cfg(true), null)
    expect(text).toContain(kitCopyNew.howLeave!)
    expect(text).not.toContain(howCopy.steps[3]!.body)
  })
  test('Add capital (account scope)', async () => {
    expect((await app(<AddMoneyPage />, cfg(false), ses(true))).text).toContain(kitCopyNew.note)
  })
  test('security panel and gauge', async () => {
    const missing = (await app(panel(false), cfg(false), ses(true))).text
    expect(missing).toContain(kitCopyNew.secKitMissing!)
    expect(missing).toContain(kitCopyNew.secNoKit!)
    expect((await app(panel(true), cfg(false), ses(true))).text).toContain(kitCopyNew.secKitDone!)
    expect((await app(<SecurityGauge sec={level2(false)} />, cfg(false), ses(true))).text).toContain(kitCopyNew.secNoKit!)
  })
  test('no new text names a recovery it does not give', () => {
    for (const s of Object.values(kitCopyNew)) expect(s).not.toMatch(/recovers? your account|restores? your account/i)
  })
})
