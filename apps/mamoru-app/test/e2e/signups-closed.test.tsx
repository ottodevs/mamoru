import { afterEach, describe, expect, test } from 'bun:test'
import type { AppConfig } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import { ApiContext, ApiRequestError, joinSignupList, SIGNUP_LIST_URL } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { emailLooksRight, signupsClosedCopy, signupsClosedError } from '../../src/web/components/signups-closed.tsx'
import { fixtureClient, fixtureConfig } from '../../src/web/fixtures/client.ts'
import { signatureCopy } from '../../src/web/lib/signature.ts'
import { signInCopy } from '../../src/web/lib/signin.ts'
import { Onboarding, signupsRefused } from '../../src/web/routes/onboarding.tsx'
import { render } from './render.ts'

// otto/mamoru#667: the first card while no account can be opened.

async function card(config: AppConfig, waiting: { credentialId: string } | null = null) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, config)
  qc.setQueryData(['onboarding', 'second-method'], waiting)
  const router = createRouter({ routeTree: createRootRoute({ component: () => <Onboarding onSignIn={() => {}} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('the first card', () => {
  test('open: the passkey button, as before', async () => {
    const { text } = await card(fixtureConfig)
    expect(text).toContain(signatureCopy.create.action)
    expect(text).not.toContain(signupsClosedCopy.title)
  })

  test('closed: why, the email and the way in for an existing account; nothing makes a passkey', async () => {
    const { text, html } = await card({ ...fixtureConfig, signupsClosed: true })
    expect(text).toContain(signupsClosedCopy.title)
    expect(text).toContain(signupsClosedCopy.promise)
    expect(text).toContain(signInCopy.link)
    expect(html).toContain('type="email"')
    expect(text).not.toContain(signatureCopy.create.action)
  })

  test('closed, with a passkey that waits for its second way in: that step goes on', async () => {
    const { text } = await card({ ...fixtureConfig, signupsClosed: true }, { credentialId: 'waiting' })
    expect(text).not.toContain(signupsClosedCopy.title)
  })

  test('a challenge refused because they closed since the page loaded is that same answer, no other error is', () => {
    expect(signupsRefused(new ApiRequestError(503, { error: 'x', code: 'ONB_SIGNUPS_CLOSED' }))).toBe(true)
    expect(signupsRefused(new ApiRequestError(503, { error: 'x' }))).toBe(false)
    expect(signupsRefused(new Error('down'))).toBe(false)
  })
})

describe('the email', () => {
  const real = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = real
  })

  test('goes to the list of the landing alone, without cookies', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), init })
      return Response.json({ ok: true })
    }) as typeof fetch
    await joinSignupList('a@example.com')
    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe(SIGNUP_LIST_URL)
    expect(calls[0]!.init?.credentials).toBe('omit')
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ email: 'a@example.com', list: 'signups' })
  })

  test('a refusal says what to do', async () => {
    for (const [status, line] of [[400, signupsClosedCopy.invalid], [429, signupsClosedCopy.limited], [503, signupsClosedCopy.failed]] as const) {
      globalThis.fetch = (async () => Response.json({ ok: false }, { status })) as unknown as typeof fetch
      const e = await joinSignupList('a@example.com').catch((x: unknown) => x)
      expect(signupsClosedError(e)).toBe(line)
    }
    expect(signupsClosedError(new TypeError('Failed to fetch'))).toBe(signupsClosedCopy.failed)
  })

  test('the shape check', () => {
    for (const ok of ['a@example.com', 'a.b+c@sub.example.co']) expect(emailLooksRight(ok)).toBe(true)
    for (const no of ['', 'a', 'a@b', 'a b@example.com', 'a@@example.com', `${'a'.repeat(250)}@b.co`]) expect(emailLooksRight(no)).toBe(false)
  })
})
