import { describe, expect, test } from 'bun:test'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { FeedbackFlow, feedbackCopy, FeedbackForm, type FeedbackStart } from '../../src/web/components/feedback-dialog.tsx'
import { fixtureClient, fixtureConfig, fixtureFunding, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY } from '../../src/web/fixtures/empty-account.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { render } from './render.ts'

/** FeedbackFlow uses react-query and the ApiContext; both need a provider even for a static render. */
function flow(start: FeedbackStart) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>
        <FeedbackFlow accountKey={FIXTURE_ACCOUNT_KEY} start={start} onLeave={() => {}} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('feedback pages (#72, #473)', () => {
  test('Help opens the support form at once: no choice to make first', () => {
    const { text, html } = flow('help')
    expect(html).toContain('data-testid="feedback-form"')
    expect(html).not.toContain('data-testid="feedback-pick"')
    expect(text).toContain(feedbackCopy.bodyLabel('support'))
  })

  test('Feedback opens on the choice of bug or idea, no form field yet', () => {
    const { text, html } = flow('feedback')
    expect(html).toContain('data-testid="feedback-pick"')
    expect(html).not.toContain('data-testid="feedback-form"')
    expect(text).toContain(feedbackCopy.bug)
    expect(text).toContain(feedbackCopy.idea)
  })

  test('the support form asks what help is needed; the bug form asks what went wrong; both carry the honeypot, contact and attach checkbox', () => {
    for (const path of ['support', 'bug', 'idea'] as const) {
      const { text, html } = render(<FeedbackForm path={path} accountKey={FIXTURE_ACCOUNT_KEY} busy={false} error={null} onBack={() => {}} onSend={() => {}} />)
      expect(text).toContain(feedbackCopy.bodyLabel(path))
      expect(text).toContain(feedbackCopy.contactLabel)
      expect(text).toContain(feedbackCopy.attachLabel)
      expect(text).toContain(feedbackCopy.send)
      expect(html).toContain('name="mamoru-leave-empty"')
      expect(html).not.toContain('name="website"')
      expect(html).toContain('aria-hidden="true"')
    }
  })

  test('the attach checkbox is disabled when there is no account to attach', () => {
    const { html } = render(<FeedbackForm path="bug" accountKey={undefined} busy={false} error={null} onBack={() => {}} onSend={() => {}} />)
    expect(html).toContain('disabled')
  })

  test('busy shows "Sending" on the submit button; a 429 shows the rate-limit copy', () => {
    expect(render(<FeedbackForm path="bug" accountKey={FIXTURE_ACCOUNT_KEY} busy error={null} onBack={() => {}} onSend={() => {}} />).text).toContain(feedbackCopy.sending)
    expect(render(<FeedbackForm path="bug" accountKey={FIXTURE_ACCOUNT_KEY} busy={false} error={feedbackCopy.rateLimited} onBack={() => {}} onSend={() => {}} />).text).toContain(
      feedbackCopy.rateLimited,
    )
  })

  for (const [path, title] of [
    ['/help', feedbackCopy.help],
    ['/feedback', feedbackCopy.feedback],
  ] as const)
    test(`${path} is a page of its own with the top bar and the footer`, async () => {
      const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
      qc.setQueryData(queryKeys.config, fixtureConfig)
      qc.setQueryData(queryKeys.session, fixtureSession)
      const router = buildRouter(createMemoryHistory({ initialEntries: [path] }))
      await router.load()
      const { text, html } = render(
        <ApiContext.Provider value={fixtureClient}>
          <QueryClientProvider client={qc}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </ApiContext.Provider>,
      )
      expect(html).toContain(`<h1 class="info-title">${title}</h1>`)
      expect(html).toContain('data-testid="log-out"')
      expect(text).toContain('How Mamoru works Help Feedback')
    })
})

describe('fixture client (#72)', () => {
  test('feedback() answers received with a fresh id each time, like the real API would', async () => {
    const a = await fixtureClient.feedback({ kind: 'bug', body: 'test one', route: '/' })
    const b = await fixtureClient.feedback({ kind: 'idea', body: 'test two', route: '/' })
    expect(a.received).toBe(true)
    expect(b.received).toBe(true)
    expect(a.id).not.toBe(b.id)
  })
})

describe('currentRoute', () => {
  test("an app path is sent as it is; anything the API would refuse becomes '/'", async () => {
    const { currentRoute } = await import('../../src/web/components/feedback-dialog.tsx')
    expect(currentRoute('/add')).toBe('/add')
    expect(currentRoute('/lab/run-1')).toBe('/lab/run-1')
    for (const odd of ['/pools/ETH%20USDC', '/a?b=1', '/a:b', 'relative', '', `/${'x'.repeat(300)}`]) expect(currentRoute(odd)).toBe('/')
  })
})
