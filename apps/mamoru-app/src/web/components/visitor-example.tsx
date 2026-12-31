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
import { Modal } from './ui.tsx'
import type { Tab } from './tabs.tsx'

/**
 * Controls that stay usable on the example: the visitor's own (OPEN ACCOUNT, SIGN IN, leaving it), the footer pages, and
 * a position's sheet (read-only facts; the /ops view counts its opener among the actions).
 */
export const EXAMPLE_ALLOW = '[data-example-allow], [data-example-allow] .sign-btn, .foot-link, .wc-open'

// otto/mamoru#520 r3 (Ot and Rowan, 8 Dec): the example's figures are made up and read like gains of a market they do
// not match: no calendar date anywhere in it, and it says, on the banner and in a card when it opens, that its figures
// are illustrative and guarantee nothing.
export const exampleBannerCopy = {
  kicker: 'Example account',
  // No break inside the amount (non-breaking space).
  sentence: `This is an example account with ${EXAMPLE_DEPOSIT.toLocaleString('en-US')}\u00a0USDC, read-only.`,
  sub: 'Illustrative figures that show how the app looks. Not your money, not a forecast, and no returns are guaranteed.',
  open: 'Open account',
  exit: 'Exit example',
}

export const exampleIntroCopy = {
  title: 'An example, not a promise',
  points: [
    'This account is made up. It shows how Mamoru looks once an account has money in it.',
    'Its figures are illustrative. They do not come from a real account or from any real market period, and they are not a forecast.',
    'Mamoru does not guarantee returns. A real account can earn less than shown, or lose value.',
  ],
  ok: 'Show the example',
  back: 'Back',
}

/** Shown once each time the visitor opens the example; switching tabs inside it does not show it again. */
let introSeen = false

/** The card the example opens with: what it is and what its figures are not. Its Back leaves the example. */
export function ExampleIntro({ open, onOk, onBack }: { open: boolean; onOk: () => void; onBack: () => void }) {
  return (
    <Modal open={open} onClose={onOk} title={exampleIntroCopy.title}>
      <div className="grid gap-4" data-testid="example-intro">
        <ul className="m-0 grid gap-2 pl-5 text-[0.95rem]">
          {exampleIntroCopy.points.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
        <div className="sheet-acts flex flex-wrap items-center justify-end gap-3">
          <button type="button" className="chipbtn max-[760px]:order-1" onClick={onBack} data-testid="example-intro-back">
            {exampleIntroCopy.back}
          </button>
          <button type="button" className="tr-btn dark" onClick={onOk} data-testid="example-intro-ok">
            {exampleIntroCopy.ok}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** otto/mamoru#520 (Ot, 8 Dec): the example's notice is the sign banner itself, its one action OPEN ACCOUNT, and the way out. */
export function ExampleBanner({ onOpen, onExit }: { onOpen: () => void; onExit: () => void }) {
  return (
    <div className="contents" data-example-allow="">
      <SignBanner kicker={exampleBannerCopy.kicker} label={exampleBannerCopy.open} sentence={exampleBannerCopy.sentence} sub={exampleBannerCopy.sub} onSign={onOpen} testid="example-banner" btnTestid="visitor-open">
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
  const [intro, setIntro] = useState(() => !introSeen)
  const leave = () => {
    introSeen = false
    onExit()
  }
  const frame: ExampleFrame = { onSignIn, opened: x.opened, banner: <ExampleBanner onOpen={onOpen} onExit={leave} /> }
  return (
    <ApiContext.Provider value={x.api}>
      <QueryClientProvider client={x.qc}>
        <ExampleFrameContext.Provider value={frame}>
          <ChainProvider chainId={8453}>
            <div ref={root} className="contents" data-testid="example-account" inert={inert || undefined}>
              <HomeView key={EXAMPLE_KEY} accountKey={EXAMPLE_KEY} tab={tab} />
            </div>
            <ExampleIntro
              open={intro && !inert}
              onOk={() => {
                introSeen = true
                setIntro(false)
              }}
              onBack={leave}
            />
          </ChainProvider>
        </ExampleFrameContext.Provider>
      </QueryClientProvider>
    </ApiContext.Provider>
  )
}
