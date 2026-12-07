// otto/mamoru#520: the API the example account's screens talk to. Its own reads answer from the frozen replay
// (account.ts); the public ones (pools, Stats, the app config) and feedback go to Mamoru as for anyone; every other
// call (anything that would prepare, sign, send or change something) is refused, so nothing can act on the example.
import type { SessionView } from '@mamoru/domain'
import type { QueryClient } from '@tanstack/react-query'
import { queryKeys } from '../api/queries.ts'
import { ApiRequestError, type ApiClient } from '../api/client.ts'
import { EXAMPLE_KEY, exampleAccount, type ExampleAccount } from './account.ts'

const exampleSession: SessionView = { userId: EXAMPLE_KEY, accountKey: EXAMPLE_KEY, recoverySaved: true }

export const exampleClientCopy = { refused: 'This is an example account. Open an account to do this with your own money.' }

const refuse = (): Promise<never> => Promise.reject(new ApiRequestError(403, { error: exampleClientCopy.refused, code: 'EXAMPLE_READ_ONLY' }))

/** `a`: the example at the time the page opened it (account.ts). */
export function exampleClient(live: ApiClient, a: ExampleAccount = exampleAccount()): ApiClient {
  const session = exampleSession
  const answer = <T>(v: T) => Promise.resolve(structuredClone(v))
  const reads: Partial<ApiClient> = {
    config: () => live.config(),
    session: () => answer(session),
    pools: () => live.pools(),
    stats: () => live.stats(),
    feedback: (body) => live.feedback({ ...body, attachAccount: false }),
    apy: () => answer(a.apy),
    funding: () => answer(a.funding),
    yieldLedger: () => answer(a.yieldLedger),
    valueSeries: () => answer(a.valueSeries),
    vsIdle: () => answer(a.vsIdle),
    ops: () => answer({ ops: a.ops }),
    otherChains: () => answer({ address: a.funding.address, accountChainId: 8453, chains: [] }),
    recoveryRequests: () => answer({ requests: [] }),
    withdrawAssets: () => answer({ assets: [] }),
  }
  // Every other method of the client refuses.
  return { ...(Object.fromEntries(Object.keys(live).map((k) => [k, refuse])) as unknown as ApiClient), ...reads }
}

/** The example's reads put in its cache up front: its screens paint at once, with no loading look (the data is static). */
export function seedExample(qc: QueryClient, a: ExampleAccount): void {
  qc.setQueryData(queryKeys.session, exampleSession)
  qc.setQueryData(queryKeys.funding(EXAMPLE_KEY), a.funding)
  qc.setQueryData(queryKeys.ops(EXAMPLE_KEY), { ops: a.ops })
  qc.setQueryData(queryKeys.yieldLedger(EXAMPLE_KEY), a.yieldLedger)
  qc.setQueryData(queryKeys.valueSeries(EXAMPLE_KEY), a.valueSeries)
  qc.setQueryData([...queryKeys.vsIdle(EXAMPLE_KEY), 'usdc'], a.vsIdle)
  qc.setQueryData(queryKeys.apy, a.apy)
}
