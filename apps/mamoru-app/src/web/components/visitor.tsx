// otto/mamoru#520, behind the /ops flag visitor_example: the app for a visitor without an account. The four tabs, SIGN IN
// in the top bar, OPEN ACCOUNT where an owner has ADD CAPITAL · WITHDRAW. Never an example by default: the visitor asks
// for it ("See an example account"). Then the visitor sees, read-only, the screens an account gets after its deposit
// (visitor-example.tsx, Ot 7 and 8 Dec) under the example's banner, its one OPEN ACCOUNT. Stats is the public Stats,
// the same for everyone. Nothing here reads or writes an account.
import { lazy, Suspense, useState, type ReactNode } from 'react'
import { StatsContent, statsDrawnBefore } from '../routes/stats.tsx'
import { TopNav } from './nav.tsx'
import { SiteFooter } from './site-footer.tsx'
import { TabHead, TabSkeleton, tabCopy, type Tab } from './tabs.tsx'
import '../deposit-first.css'
import '../top-row.css'

// The example and its replay load only when the visitor asks for it.
const VisitorExample = lazy(() => import('./visitor-example.tsx'))

export const visitorCopy = {
  morning: 'Good morning!',
  afternoon: 'Good afternoon!',
  evening: 'Good evening!',
  sub: 'Ready to put your money to work?',
  open: 'Open account',
  example: 'See an example account',
  portfolio: 'No account here yet. Open one with a passkey, or see first how an account looks.',
  positions: 'Your positions show here once your account is open and funded.',
  history: 'Nothing here yet. Every move Mamoru makes with your money will show here, from your first deposit.',
}

/** The Portfolio title by the visitor's local hour: morning until 12, afternoon until 19, evening after. */
export function greeting(hour: number): string {
  return hour < 12 ? visitorCopy.morning : hour < 19 ? visitorCopy.afternoon : visitorCopy.evening
}

/** One line and the way to the example (asked for, never by default); OPEN ACCOUNT is in the header. */
function Pointer({ line, testid, onExample }: { line: string; testid: string; onExample: () => void }) {
  return (
    <section className="df-pointer" data-testid={testid}>
      <p>{line}</p>
      <button type="button" className="ex-ask" onClick={onExample} data-testid="visitor-example">
        {visitorCopy.example}
      </button>
    </section>
  )
}

/**
 * The visitor's page on one tab. `example` is the AppShell's state (kept across tab switches, never stored), so the
 * example lasts until the visitor leaves it, opens an account or signs in. `hour` is for tests; the page reads the clock.
 */
export function VisitorView({ tab, example, onExample, onExit, onOpen, onSignIn, hour, inert = false }: {
  tab: Tab
  /** A card (create, sign in) is open over the page: nothing behind it can be focused or used. */
  inert?: boolean
  example: boolean
  onExample: () => void
  onExit: () => void
  onOpen: () => void
  onSignIn: () => void
  hour?: number
}) {
  const [h] = useState(() => hour ?? new Date().getHours())
  // otto/mamoru#595: decided once, at mount: a frame that takes over Stats already drawn does not fade in again.
  const [enters] = useState(() => !(tab === 'stats' && statsDrawnBefore()))
  const show = () => {
    onExample()
    window.scrollTo({ top: 0 })
  }
  // One OPEN ACCOUNT per tab, in the header. Stats (Ot, 8 Dec) is the same page for everyone: no action, no notice. The
  // example has its own banner with OPEN ACCOUNT, and no greeting.
  const head = (t: Tab) =>
    t === 'stats' ? (
      <TabHead tab={t} />
    ) : (
    <TabHead
      tab={t}
      title={t === 'portfolio' ? greeting(h) : undefined}
      sub={t === 'portfolio' ? visitorCopy.sub : undefined}
      end={
        <div className="tr-acts">
          <button type="button" className="tr-btn dark" onClick={onOpen} data-testid="visitor-open" data-example-allow="">
            {visitorCopy.open}
          </button>
        </div>
      }
    />
    )
  const page = (body: ReactNode, header: ReactNode = head(tab)) => (
    <main className={enters ? 'page home enter' : 'page home'} data-tab={tab} data-visitor={example ? 'example' : 'empty'} inert={inert || undefined}>
      <title>{tab === 'portfolio' ? 'Mamoru' : `Mamoru · ${tabCopy[tab].title}`}</title>
      <TopNav onSignIn={onSignIn} inert={inert} />
      {header}
      {body}
      <SiteFooter />
    </main>
  )
  if (example && tab !== 'stats')
    return (
      <Suspense fallback={page(<TabSkeleton />, <TabHead tab={tab} />)}>
        <VisitorExample tab={tab} onOpen={onOpen} onExit={onExit} onSignIn={onSignIn} inert={inert} />
      </Suspense>
    )
  return page(
    tab === 'portfolio' ? (
      <Pointer line={visitorCopy.portfolio} testid="visitor-portfolio" onExample={show} />
    ) : tab === 'positions' ? (
      <Pointer line={visitorCopy.positions} testid="visitor-positions" onExample={show} />
    ) : tab === 'history' ? (
      <Pointer line={visitorCopy.history} testid="visitor-history" onExample={show} />
    ) : (
      <div className="sx">
        <StatsContent />
      </div>
    ),
  )
}
