// otto/mamoru#520 (Ot, 7 Dec): the visitor's example account is the app an account gets after its deposit, read-only.
// The same HomeView, on the example's own API (example/client.ts: a Lab replay of 10,530 USDC, every write refused) and
// its own query cache, so nothing of it mixes with the visitor's reads. What differs is only what the visitor's page gives
// it (lib/example-frame.ts): the example's banner (the sign banner's design) with its one OPEN ACCOUNT, no actions in
// the tabs' headers, SIGN IN in the top bar. Every other control that could act is switched off (lib/ops-view.ts guardView, within this page only);
// tabs, period chips, drawers and sheets work as on any account. Loaded only when the visitor asks for the example.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import { ApiContext, useApi } from '../api/client.ts'
import { EXAMPLE_DEPOSIT, EXAMPLE_KEY, exampleAccount } from '../example/account.ts'
import { exampleClient, seedExample } from '../example/client.ts'
import { ChainProvider } from '../lib/chain.tsx'
import { ExampleFrameContext, type ExampleFrame } from '../lib/example-frame.ts'
import { guardView } from '../lib/ops-view.ts'
import { HomeView } from '../routes/home.tsx'
import { SignBanner } from './sign-banner.tsx'
import type { Tab } from './tabs.tsx'

/**
 * Controls that stay usable on the example: the visitor's own (OPEN ACCOUNT, SIGN IN, leaving it), the footer pages, and
 * a position's sheet (read-only facts; the /ops view counts its opener among the actions).
 */
export const EXAMPLE_ALLOW = '[data-example-allow], [data-example-allow] .sign-btn, .foot-link, .wc-open'

export const exampleBannerCopy = {
  kicker: 'Example account',
  // No break inside the date or the amount (non-breaking spaces).
  sentence: (opened: number) =>
    `This is an example account: ${EXAMPLE_DEPOSIT.toLocaleString('en-US')}\u00a0USDC opened ${new Date(opened).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).replace(/ /g, '\u00a0')}, read-only.`,
  sub: 'Open an account to see your own money here.',
  open: 'Open account',
  exit: 'Exit example',
}

/** otto/mamoru#520 (Ot, 8 Dec): the example's notice is the sign banner itself, its one action OPEN ACCOUNT, and the way out. */
export function ExampleBanner({ opened, onOpen, onExit }: { opened: number; onOpen: () => void; onExit: () => void }) {
  return (
    <div className="contents" data-example-allow="">
      <SignBanner kicker={exampleBannerCopy.kicker} label={exampleBannerCopy.open} sentence={exampleBannerCopy.sentence(opened)} sub={exampleBannerCopy.sub} onSign={onOpen} testid="example-banner" btnTestid="visitor-open">
        <button type="button" className="ex-exit" onClick={onExit} data-example-allow="" data-testid="example-exit">
          {exampleBannerCopy.exit}
        </button>
      </SignBanner>
    </div>
  )
}

export default function VisitorExample({ tab, onOpen, onExit, onSignIn, now, inert = false }: { tab: Tab; onOpen: () => void; onExit: () => void; onSignIn: () => void; /** Tests: the example's clock. */ now?: number; /** A card is open over the page: nothing of the example can be focused or used. */ inert?: boolean }) {
  const live = useApi()
  // Opened once: the example's clock, its client and its cache stay for as long as the visitor looks at it.
  const [x] = useState(() => {
    const a = exampleAccount(now)
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, staleTime: Infinity } } })
    seedExample(qc, a)
    return { opened: a.openedAt, api: exampleClient(live, a), qc }
  })
  const root = useRef<HTMLDivElement>(null)
  // A layout effect: the guard is gone in the same commit that removes the example, before any card it opens renders.
  useLayoutEffect(() => (root.current && typeof document !== 'undefined' ? guardView(document, { within: root.current, allow: EXAMPLE_ALLOW }) : undefined), [])
  const frame: ExampleFrame = { onSignIn, banner: <ExampleBanner opened={x.opened} onOpen={onOpen} onExit={onExit} /> }
  return (
    <ApiContext.Provider value={x.api}>
      <QueryClientProvider client={x.qc}>
        <ExampleFrameContext.Provider value={frame}>
          <ChainProvider chainId={8453}>
            <div ref={root} className="contents" data-testid="example-account" inert={inert || undefined}>
              <HomeView key={EXAMPLE_KEY} accountKey={EXAMPLE_KEY} tab={tab} />
            </div>
          </ChainProvider>
        </ExampleFrameContext.Provider>
      </QueryClientProvider>
    </ApiContext.Provider>
  )
}
