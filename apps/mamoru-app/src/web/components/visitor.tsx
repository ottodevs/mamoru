// otto/mamoru#520, behind the /ops flag visitor_example: the app for a visitor without an account. The four tabs, SIGN IN
// in the top bar, OPEN ACCOUNT where an owner has ADD CAPITAL · WITHDRAW. Never an example by default: the visitor asks
// for it ("See an example account"), and while it shows its notice stays on top of every tab with the way to open an
// account and the way out. The example is the one of #521 (made-up amount, Mamoru's real rates and shares from Stats);
// nothing here reads or writes an account.
import { useState } from 'react'
import { useStats } from '../api/queries.ts'
import { StatsContent } from '../routes/stats.tsx'
import { ExampleAccount, exampleCopy, ExampleNotice } from './example-account.tsx'
import { TopNav } from './nav.tsx'
import { SiteFooter } from './site-footer.tsx'
import { TabHead, tabCopy, type Tab } from './tabs.tsx'
import '../deposit-first.css'
import '../top-row.css'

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
  stats: 'See how an account would look at these rates.',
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
      <button type="button" className="tr-btn" onClick={onExample} data-testid="visitor-example">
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
  const stats = useStats(example)
  const show = () => {
    onExample()
    window.scrollTo({ top: 0 })
  }
  const open = (
    <div className="tr-acts">
      <button type="button" className="tr-btn dark" onClick={onOpen} data-testid="visitor-open">
        {visitorCopy.open}
      </button>
    </div>
  )
  return (
    <main className="page home enter" data-tab={tab} data-visitor={example ? 'example' : 'empty'} inert={inert || undefined}>
      <title>{tab === 'portfolio' ? 'Mamoru' : `Mamoru · ${tabCopy[tab].title}`}</title>
      <TopNav onSignIn={onSignIn} inert={inert} />
      {example ? (
        <div className="wc-notes frame-notes" data-testid="example-frame">
          <div className="wc-note" data-testid="example-note">
            <ExampleNotice visitor onAdd={onOpen} onExit={onExit} />
          </div>
        </div>
      ) : null}
      <TabHead tab={tab} title={tab === 'portfolio' ? greeting(h) : undefined} sub={tab === 'portfolio' ? visitorCopy.sub : undefined} end={open} />
      {tab === 'portfolio' ? (
        example ? <ExampleAccount stats={stats.data} view="portfolio" /> : <Pointer line={visitorCopy.portfolio} testid="visitor-portfolio" onExample={show} />
      ) : tab === 'positions' ? (
        example ? <ExampleAccount stats={stats.data} view="positions" /> : <Pointer line={visitorCopy.positions} testid="visitor-positions" onExample={show} />
      ) : tab === 'history' ? (
        example ? (
          <section className="df-pointer" data-testid="visitor-history">
            <p>{exampleCopy.history}</p>
          </section>
        ) : (
          <Pointer line={visitorCopy.history} testid="visitor-history" onExample={show} />
        )
      ) : (
        <>
          {example ? null : <Pointer line={visitorCopy.stats} testid="visitor-stats" onExample={show} />}
          <div className="sx">
            <StatsContent />
          </div>
        </>
      )}
      <SiteFooter />
    </main>
  )
}
