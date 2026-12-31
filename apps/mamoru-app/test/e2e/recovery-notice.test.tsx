import { describe, expect, test } from 'bun:test'
import type { FundingView, RecoveryRequestView, SessionView } from '@mamoru/domain'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'
import { ApiContext } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { cancelOf, RecoveryNotice, recoveryBand, recoveryNoticeCopy, toCancel, toldBy, WATCH_LAG_MS } from '../../src/web/components/recovery-notice.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { dashboardV23, v23Ops } from '../../src/web/fixtures/money.ts'
import { poolsResponse } from '../../src/web/fixtures/pools.ts'
import { fixtureStats } from '../../src/web/fixtures/stats.ts'
import { buildRouter } from '../../src/web/router.tsx'
import { rememberCredential } from '../../src/web/lib/passkey-sign.ts'
import { loaded, preloadSigningCode } from '../../src/web/lib/signing-code.ts'
import { render } from './render.ts'

// otto/mamoru#512, behind the /ops flag recovery_alert_banner: Home's band for the recovery requests pending on the owner's Safes,
// with the passkey's cancel, on the Base Safe first and then on the account's others (#652).

const base: RecoveryRequestView = { chainId: 8453, chain: 'Base', safe: FIXTURE_ADDRESS.toLowerCase(), module: '0x088f6cfd8bb1ddb1bb069ccb3fc1a98927d233f2', startedAt: '2026-12-05T10:00:00.000Z', executeAfter: '2099-12-12T10:00:00.000Z', ours: false }
const ethereum: RecoveryRequestView = { ...base, chainId: 1, chain: 'Ethereum' }
const monad: RecoveryRequestView = { ...base, chainId: 143, chain: 'Monad', safe: '0x4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e4e', accountKey: FIXTURE_ACCOUNT_KEY }

function providers(el: ReactElement, qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })) {
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>{el}</QueryClientProvider>
    </ApiContext.Provider>,
  )
}

const band = (requests: RecoveryRequestView[], cancelOn: typeof FIXTURE_ADDRESS | null = FIXTURE_ADDRESS, off: RecoveryRequestView[] = []) => providers(<RecoveryNotice off={off} requests={requests} accountKey={FIXTURE_ACCOUNT_KEY} cancelOn={cancelOn} onCancelled={() => {}} onSecurity={() => {}} />)

describe('the recovery band', () => {
  test('says what happens and when, and offers the cancel on the Base Safe', () => {
    const { html, text } = band([base])
    expect(html).toContain('class="sign-band"')
    expect(text).toContain(recoveryNoticeCopy.title)
    expect(text).toMatch(/On 1[123] December at \d\d:\d\d a new passkey takes over and yours stops working\. If you did not start this, cancel it now\./)
    expect(html).toContain('data-testid="recovery-cancel"')
    expect(text).toContain(recoveryNoticeCopy.notMe)
  })
  test('no cancel, and no word of one, where the app has none: another Safe, an /ops view', () => {
    // Looked at only: not one of its other Safes either.
    expect(toCancel([monad], null, FIXTURE_ACCOUNT_KEY)).toBeNull()
    const other = '0x1111111111111111111111111111111111111111'
    for (const { html, text } of [band([{ ...ethereum, safe: other }]), band([{ ...base, safe: other }]), band([base], null), band([monad, ethereum], null)]) {
      expect(html).not.toContain('data-testid="recovery-cancel"')
      expect(text).not.toContain('cancel it now')
      expect(text).toContain('a new passkey takes over on ')
    }
  })
  test('several networks are one band: the first date, and a line for each', () => {
    const { html, text } = band([{ ...monad, executeAfter: '2099-12-14T10:00:00.000Z' }, base])
    expect(html.match(/class="sign-band"/g)?.length).toBe(1)
    expect(text).toContain(recoveryNoticeCopy.sub(base.executeAfter, 'Base'))
    expect(text).toContain(recoveryNoticeCopy.on('Monad', '2099-12-14T10:00:00.000Z'))
    expect(html.match(/data-testid="recovery-cancel"/g)?.length).toBe(1)
    // The one date is the first of the two; the button says which network it is for.
    expect(text).toContain(recoveryNoticeCopy.cancelOn('Base'))
  })
  test('past its date it says so, never a day that is gone', () => {
    const { text } = band([{ ...base, executeAfter: '2026-01-12T10:00:00.000Z' }])
    expect(text).toContain('At any moment a new passkey takes over')
    expect(text).not.toContain('January')
  })
  test('another network first: the date is still the one of the network the button cancels', () => {
    const sooner = { ...monad, executeAfter: '2099-12-01T10:00:00.000Z' }
    const { text } = band([sooner, base])
    expect(text).toContain(recoveryNoticeCopy.sub(base.executeAfter, 'Base'))
    expect(text).toContain(recoveryNoticeCopy.on('Monad', sooner.executeAfter))
  })
  test('one cancelled and another waiting: both lines, and the cancel is of the one that waits', () => {
    const { html, text } = band([monad], FIXTURE_ADDRESS, [base])
    expect(text).toContain(recoveryNoticeCopy.offOn('Base'))
    expect(text).toContain(recoveryNoticeCopy.sub(monad.executeAfter, 'Monad'))
    expect([html.match(/data-testid="recovery-cancel"/g)?.length, text.includes(recoveryNoticeCopy.cancelOn('Monad'))]).toEqual([1, true])
  })
  test('one alone on another network: it says which, and its cancel does too (#652)', () => {
    for (const r of [ethereum, monad]) {
      const { html, text } = band([r])
      expect([html.includes('data-testid="recovery-cancel"'), text.includes(recoveryNoticeCopy.sub(r.executeAfter, r.chain)), text.includes(recoveryNoticeCopy.cancelOn(r.chain))]).toEqual([true, true, true])
    }
  })
  test('which one the button cancels: the one on Base, else the one that ends first; never one on a Safe that is not the account\'s (#652)', () => {
    const [soon, late] = [{ ...ethereum, executeAfter: '2099-12-01T10:00:00.000Z' }, { ...monad, executeAfter: '2099-12-20T10:00:00.000Z' }]
    const of = (l: RecoveryRequestView[], on: typeof FIXTURE_ADDRESS | null = FIXTURE_ADDRESS) => toCancel(l, on, FIXTURE_ACCOUNT_KEY)
    expect([of([soon, late, base]), of([late, soon]), of([late]), of([{ ...soon, safe: monad.safe }, late]), of([{ ...soon, safe: monad.safe }]), of([]), of([base], null)]).toEqual([base, soon, late, late, null, null, null])
    // A network that Mamoru has no cancel for.
    expect(of([{ ...base, chainId: 10 }])).toBeNull()
  })
  test('one person with two accounts: the button is of the account that is open; a Safe on Monad with no account named has none (#652)', () => {
    const of = (...l: RecoveryRequestView[]) => toCancel(l, FIXTURE_ADDRESS, FIXTURE_ACCOUNT_KEY)
    const theirs = { ...monad, safe: '0x4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f4f', accountKey: 'another-account', executeAfter: '2099-12-01T10:00:00.000Z' }
    const { accountKey: _, ...unnamed } = monad
    expect([of(theirs, monad), of(theirs), of(unnamed), of({ ...base, accountKey: 'another-account' })]).toEqual([monad, null, null, null])
    // It still says that it waits, and that is all.
    const { html, text } = band([theirs])
    expect([html.includes('data-testid="recovery-cancel"'), text.includes(recoveryNoticeCopy.subOnly('Monad', theirs.executeAfter))]).toEqual([false, true])
  })
  test('a cancel that fails gives the button to the next one, in turns: one network that does not answer keeps nobody from the others (#652)', () => {
    const of = (...failed: RecoveryRequestView[]) => toCancel([base, ethereum, { ...monad, executeAfter: '2099-12-20T10:00:00.000Z' }], FIXTURE_ADDRESS, FIXTURE_ACCOUNT_KEY, failed.map((r) => `${r.chainId}:${r.safe.toLowerCase()}:${r.module.toLowerCase()}:${r === monad ? '2099-12-20T10:00:00.000Z' : r.executeAfter}`))?.chain
    expect([of(), of(base), of(base, ethereum), of(base, ethereum, monad), of(base, ethereum, monad, base), of(ethereum)]).toEqual(['Base', 'Ethereum', 'Monad', 'Base', 'Ethereum', 'Base'])
    // One alone stays the button's, however often it failed.
    expect(toCancel([base], FIXTURE_ADDRESS, FIXTURE_ACCOUNT_KEY, [`8453:${base.safe}:${base.module}:${base.executeAfter}`])).toBe(base)
  })
  test('the tap prepares the cancel of that request, on its Safe, and the second one approves what was prepared (#652)', async () => {
    const calls: unknown[][] = []
    const fake = (name: string, r: unknown) => async (...a: unknown[]) => (calls.push([name, ...a.filter((x) => x !== fixtureClient)]), r)
    const account = { prepareCancel: fake('prepareCancel', 'P'), approveCancel: fake('approveCancel', undefined) }
    const safes = { prepareCancelOn: fake('prepareCancelOn', 'Q'), approveThere: fake('approveThere', undefined) }
    const due = String(Date.parse(base.executeAfter) / 1000)
    await (await cancelOf({ home: account, there: safes } as never, fixtureClient, 'k', FIXTURE_ADDRESS, base))('cred')
    await (await cancelOf({ there: safes } as never, fixtureClient, 'k', FIXTURE_ADDRESS, monad))('cred')
    expect(calls).toEqual([
      ['prepareCancel', 'k', FIXTURE_ADDRESS, { module: base.module, due }],
      ['approveCancel', 'k', FIXTURE_ADDRESS, 'P', 'cred'],
      ['prepareCancelOn', 'k', FIXTURE_ADDRESS, { chainId: 143, safe: monad.safe }, { module: monad.module, executeAfter: due }],
      ['approveThere', 'k', 'Q', 'cred'],
    ])
  })
  test('nothing waits any more: it says what was cancelled from here, never that the account is as it was', () => {
    const { text } = band([], FIXTURE_ADDRESS, [base])
    expect(text).toContain('Cancelled on Base.')
    expect(text).not.toContain('stays as it was')
    expect(text).toContain(recoveryNoticeCopy.after)
  })
})

describe('what the band shows after a cancel from the page', () => {
  const at = 1_000_000
  const done = { request: base, at, told: false }
  const again = { ...base, executeAfter: '2100-01-02T10:00:00.000Z' }
  test('the watch may list it a little longer: it does not wait, and the cancel is said', () => {
    expect(recoveryBand([base, monad], [done], at + 1_000)).toEqual({ waiting: [monad], off: [base] })
  })
  test('listed by a later read, it waits again and nothing says cancelled', () => {
    expect(recoveryBand([base], [done], at + WATCH_LAG_MS)).toEqual({ waiting: [base], off: [] })
  })
  test('a new request on the same Safe is an alarm by itself, without the old cancel', () => {
    for (const told of [false, true]) expect(recoveryBand([again], [{ ...done, told }], at + 1_000)).toEqual({ waiting: [again], off: [] })
  })
  test('two that end in the same second, each on its own module: only the one that was cancelled goes (#615)', () => {
    const long = { ...base, module: '0x9bacd92f4687db306d7ded5d4513a51ea05df25b' }
    expect(recoveryBand([base, long], [done], at + 1_000)).toEqual({ waiting: [long], off: [] })
    expect(recoveryBand([base, long], [{ ...done, request: long }], at + 1_000).waiting).toEqual([base])
  })
  test('from a Worker before a rollback, which names no module: shown, and told apart by the date (#613)', () => {
    const [old, later] = [base, again].map(({ module: _, ...r }) => r as RecoveryRequestView)
    expect(() => recoveryBand([old!, later!], [{ ...done, request: old! }], at + 1_000)).not.toThrow()
    expect(recoveryBand([old!, later!], [{ ...done, request: old! }], at + 1_000)).toEqual({ waiting: [later!], off: [] })
    expect(toldBy([done], [later!])).toEqual([{ ...done, told: true }])
  })
  test('once another request waited there, the old cancel is never said again', () => {
    const after = toldBy([done], [again])
    expect(recoveryBand([], after, at + 1_000)).toEqual({ waiting: [], off: [] })
    // Still remembered for a watch that is behind; and nothing changes for another network.
    expect(recoveryBand([base], after, at + 1_000).waiting).toEqual([])
    const kept = [done]
    expect(toldBy(kept, [monad])).toBe(kept)
  })
  test('read once, it is not said again', () => {
    expect(recoveryBand([], [{ ...done, told: true }], at + 1_000)).toEqual({ waiting: [], off: [] })
    expect(recoveryBand([], [done], at + WATCH_LAG_MS * 9)).toEqual({ waiting: [], off: [base] })
  })
})

describe('on Home, behind recovery_alert_banner', () => {
  const still = (): FundingView => {
    const f = dashboardV23()
    return { ...f, money: { ...f.money!, inFlight: [] } }
  }
  async function home(session: SessionView) {
    const router = buildRouter(createMemoryHistory({ initialEntries: ['/'] }))
    await router.load()
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.config, fixtureConfig)
    qc.setQueryData(queryKeys.session, session)
    qc.setQueryData(queryKeys.pools, poolsResponse)
    qc.setQueryData(queryKeys.funding(FIXTURE_ACCOUNT_KEY), still())
    qc.setQueryData(queryKeys.ops(FIXTURE_ACCOUNT_KEY), { ops: v23Ops() })
    qc.setQueryData(queryKeys.ethereumSibling(FIXTURE_ACCOUNT_KEY), { state: 'none', offered: false })
    qc.setQueryData(queryKeys.otherChains(FIXTURE_ACCOUNT_KEY), { address: FIXTURE_ADDRESS, accountChainId: 8453, chains: [] })
    qc.setQueryData(queryKeys.stats, fixtureStats)
    // The same requests either way: only the flag decides whether they show.
    qc.setQueryData(queryKeys.recoveryRequests(FIXTURE_ACCOUNT_KEY), { requests: [base, monad] })
    qc.setQueryData(queryKeys.recoveryRequests(''), { requests: [base, monad] })
    return providers(<RouterProvider router={router} />, qc)
  }
  const session: SessionView = { ...fixtureSession, recoverySaved: true, address: FIXTURE_ADDRESS }

  test('on: one band for both requests, and no other notice; the Base one has its cancel', async () => {
    const { html } = await home({ ...session, recoveryAlertBanner: true })
    expect(html.match(/class="sign-band"/g)?.length).toBe(1)
    expect(html.match(/data-testid="recovery-note"/g)?.length).toBe(1)
    expect(html.match(/data-testid="recovery-cancel"/g)?.length).toBe(1)
  })
  test('off: no note, whatever was read', async () => {
    const { html } = await home(session)
    expect(html).not.toContain('recovery-note')
  })
  test('an /ops view: the band shows, with no cancel', async () => {
    const { html } = await home({ ...session, recoveryAlertBanner: true, readOnly: true })
    expect(html.match(/data-testid="recovery-note"/g)?.length).toBe(1)
    expect(html).not.toContain('data-testid="recovery-cancel"')
  })
})

// otto/mamoru#632: no button is drawn off only because its own code has not arrived.
describe('the cancel button and its code', () => {
  const buttonTag = (html: string) => html.match(/<button[^>]*data-testid="recovery-cancel"[^>]*>/)?.[0] ?? ''
  test('with the passkey on this device, SIGN is on before the signing code has loaded', () => {
    const store = new Map<string, string>()
    const g = globalThis as { localStorage?: unknown }
    const before = g.localStorage
    g.localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }
    try {
      rememberCredential(FIXTURE_ACCOUNT_KEY, 'cred-1')
      expect(loaded().account).toBeUndefined()
      const { html } = band([base])
      expect(buttonTag(html)).not.toBe('')
      expect(buttonTag(html)).not.toContain('disabled')
    } finally {
      g.localStorage = before
    }
  })
  test('the preload asks for every signing module and the screens start from what arrived', async () => {
    await preloadSigningCode(true)
    const l = loaded()
    expect(typeof l.account?.prepareCancel).toBe('function')
    expect(l.guardian).toBeDefined()
    expect(l.signers).toBeDefined()
  })
})
