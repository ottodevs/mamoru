import { describe, expect, test } from 'bun:test'
import type { AppConfig, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { TopNav } from '../../src/web/components/nav.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { passkeyLabel } from '../../src/web/lib/passkey.ts'
import { SignInCard } from '../../src/web/routes/signin.tsx'
import { render } from './render.ts'

// otto/mamoru#531: tell production from beta at sign-in, behind the /ops flag signin_env_hint (AppConfig.envHint).

const short = `${FIXTURE_ADDRESS.slice(0, 6)}…${FIXTURE_ADDRESS.slice(-4)}`
const card = (betaHint?: boolean) => render(<SignInCard busy={false} problem={null} remembered={false} onSignIn={() => {}} onRemembered={() => {}} onCreate={() => {}} betaHint={betaHint} />)

async function nav(config: AppConfig, session: SessionView | null) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, config)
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

describe('sign-in card', () => {
  test('flag off: no beta line (the card as before)', () => {
    const { text, html } = card()
    expect(text).not.toContain('Beta account?')
    expect(html).not.toContain('signin-beta')
  })
  test('production with the flag: one line linking to beta.mamoru.lol', () => {
    const { text, html } = card(true)
    expect(text).toContain('Beta account? Sign in at beta.mamoru.lol')
    expect(html).toContain('href="https://beta.mamoru.lol"')
  })
})

describe('passkey label', () => {
  test('beta adds the environment; production and flag off stay as #489 named them', () => {
    expect(passkeyLabel(FIXTURE_ADDRESS, true)).toBe(`Mamoru beta ${short}`)
    expect(passkeyLabel(FIXTURE_ADDRESS)).toBe(`Mamoru ${short}`)
    expect(passkeyLabel('not an address', true)).toBe('Mamoru account')
  })
})

describe('top bar', () => {
  const signedIn: SessionView = { ...fixtureSession, address: FIXTURE_ADDRESS }
  test('flag off: no account or environment shown', async () => {
    const { html } = await nav(fixtureConfig, signedIn)
    expect(html).not.toContain('nav-account')
    expect(html).toContain('log-out')
  })
  test('on: the short address and the environment, on both hosts', async () => {
    const prod = await nav({ ...fixtureConfig, envHint: 'prod' }, signedIn)
    expect(prod.text).toContain(`${short} · Production`)
    const beta = await nav({ ...fixtureConfig, envHint: 'beta' }, signedIn)
    expect(beta.text).toContain(`${short} · Beta`)
  })
  test('signed out: nothing, even with the flag on', async () => {
    const { html } = await nav({ ...fixtureConfig, envHint: 'prod' }, null)
    expect(html).not.toContain('nav-account')
  })
})
