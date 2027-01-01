import { afterAll, beforeAll, expect, jest, test } from 'bun:test'
import type { OpView } from '@mamoru/domain'
import { environmentManager, focusManager, QueryClient, QueryClientProvider, QueryObserver, type QueryObserverOptions } from '@tanstack/react-query'
import { renderToStaticMarkup } from 'react-dom/server'
import { ApiContext, ApiRequestError, type ApiClient } from '../../src/web/api/client.ts'
import { useOps } from '../../src/web/api/queries.ts'
import { owedTo } from '../../src/web/lib/at-once.ts'
import type { Answered } from '../../src/web/lib/lost-answer.ts'

// otto/mamoru#682: the history as the page asks for it, after an approval that was answered.

const K = 'acct_5a7e'
const row: OpView = { opId: 'own-4-transfer', kind: 'transfer', state: 'confirmed', amountUsdc: '50000000', updatedAt: '2027-01-01T10:00:01.500Z', prepareId: 'p1' }

beforeAll(() => {
  jest.useFakeTimers()
  // As in a browser, with the tab in front.
  environmentManager.setIsServer(() => false)
  focusManager.setFocused(true)
})
afterAll(() => {
  jest.useRealTimers()
  environmentManager.setIsServer(() => typeof window === 'undefined')
  focusManager.setFocused(undefined)
})

/** What the hook asks the library for, followed as a page that is open does. */
function follow(qc: QueryClient, api: Partial<ApiClient>, sends: readonly Answered[]): () => void {
  let asked: QueryObserverOptions | undefined
  const real = qc.defaultQueryOptions.bind(qc)
  qc.defaultQueryOptions = ((o: QueryObserverOptions) => ((asked ??= o), real(o as never))) as never
  const Page = () => (useOps(K, true, (ops) => owedTo(ops, sends)), null)
  renderToStaticMarkup(
    <ApiContext.Provider value={api as ApiClient}>
      <QueryClientProvider client={qc}>
        <Page />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )
  return new QueryObserver(qc, asked!).subscribe(() => undefined)
}
const settle = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve()
}

test('a history that fails, and comes back without what was answered, is read again until it has it', async () => {
  const sends = [{ id: 'p1', accountKey: K, kind: 'transfer', amountUsdc: '50000000', state: 'answered', at: Date.now(), op: row }] as Answered[]
  const answers: (OpView[] | null)[] = [null, null, [], [], [row]]
  let reads = 0
  const api = {
    ops: async () => {
      const ops = answers[reads++]
      if (!ops) throw new ApiRequestError(503, null)
      return { ops }
    },
  }
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const off = follow(qc, api, sends)
  const seen: number[] = []
  for (let i = 0; i < 8; i++) {
    await settle()
    seen.push(reads)
    jest.advanceTimersByTime(4_000)
  }
  // Every four seconds, also after the two that failed. Once it has it, no more.
  expect(seen).toEqual([1, 2, 3, 4, 5, 5, 5, 5])
  off()
  qc.clear()
})
