import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useConfig, useSession, visitorExampleOn } from '../api/queries.ts'
import { navCopy, TopNav } from '../components/nav.tsx'
import { TAB_PATH, useTab, type Tab } from '../components/tabs.tsx'
import { VisitorView, visitorCopy } from '../components/visitor.tsx'
import { ChainProvider } from '../lib/chain.tsx'
import { knownCredentials } from '../lib/signin.ts'
import { HomeView } from './home.tsx'
import { Onboarding } from './onboarding.tsx'
import { SignIn } from './signin.tsx'
import { StatsPage } from './stats.tsx'

/**
 * The tabs' layout (otto/mamoru#510): one instance across Portfolio, Positions, History and Stats. With a session that has
 * an account, Home on the tab the path names; without one, /stats is the public Stats and every other tab the three
 * cards, or the sign-in card for a returning owner. otto/mamoru#520, with the /ops flag visitor_example: without an
 * account, the visitor's four tabs instead, and the cards open from OPEN ACCOUNT and SIGN IN (the sign-in card by itself
 * for a returning owner, as before).
 */
export function AppShell() {
  const tab: Tab = useTab() ?? 'portfolio'
  const session = useSession()
  const navigate = useNavigate()
  const accountKey = session.data?.accountKey
  const config = useConfig()
  // Pending or failed config read: the flag is off (the signed-out app as before, never a stale "on").
  const visitorOn = visitorExampleOn(config)
  // otto/mamoru#520: the visitor's example, asked for with a button; kept across tab switches, never stored.
  const [example, setExample] = useState(false)
  const asked = (useSearch({ strict: false }) as { signin?: true }).signin === true
  // Once the cards start, they stay until the approval is done, even after the account exists.
  const [boarding, setBoarding] = useState(false)
  useEffect(() => {
    if (session.isSuccess && !accountKey) setBoarding(true)
  }, [session.isSuccess, accountKey])
  // A returning owner: the link said so, this browser used a passkey here before, or the session ended while Home was open.
  const [known] = useState(() => knownCredentials().length > 0)
  const had = useRef(false)
  const cards = boarding || (session.isSuccess && !accountKey)
  // A deep link into the account (/positions, /history) that found no session is a returning owner: the sign-in card, over
  // the tab the link named (otto/mamoru#520: no redirect to "/?signin=true", so the URL is never lost).
  const deep = tab === 'positions' || tab === 'history'
  // otto/mamoru#520: the create card for a new visitor waits for the config (at most CONFIG_WAIT_MS, then the flag is off),
  // so it does not open only to close when the visitor's page arrives. The sign-in card never waits.
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    if (!config.isPending) return
    const t = setTimeout(() => setWaited(true), CONFIG_WAIT_MS)
    return () => clearTimeout(t)
  }, [config.isPending])
  // otto/mamoru#520: the auth card is one state, the same slot on every route and in both layouts. It opens by itself once
  // (decided, then frozen), and after that only the visitor's own actions change it (open, switch, Not now, signed in).
  // The config arriving, flipping or failing, and the route, change only the page under it.
  const decided = useRef<AuthCard | undefined>(undefined)
  const [choice, setChoice] = useState<AuthCard | undefined>(undefined)
  if (!cards) decided.current = undefined
  if (cards && decided.current === undefined) decided.current = autoCard({ returning: asked || known || had.current || deep, configSettled: !config.isPending || waited, visitor: visitorOn, tab })
  // Any auth transition (signed in, session failed, signed out) ends the visitor's choice with the cards: the next time
  // they start, they start as new.
  useEffect(() => {
    if (!cards) setChoice(undefined)
  }, [cards])
  const card = cardOf({ cards, creating: boarding && !!accountKey, choice, decided: decided.current })
  // otto/mamoru#201: one dashboard, no chain switch. The owner never picks a chain: each position names its own.
  // The session's account (Base) is the one on screen; the sleeve plumbing (#67) stays for the automatic split.
  const sleeve = (session.data?.sleeves ?? []).find((s) => s.accountKey === accountKey)
  if (accountKey && !cards) {
    had.current = true
    return (
      <ChainProvider chainId={sleeve?.chainId}>
        <HomeView key={accountKey} accountKey={accountKey} tab={tab} />
      </ChainProvider>
    )
  }
  const signedIn = () => {
    setBoarding(false)
    setChoice(undefined)
    setExample(false)
    // A deep link (/positions, /history) stays where it was; "/" drops ?signin.
    if (tab === 'portfolio') void navigate({ to: '/', search: {}, replace: true })
  }
  const openCard = (c: 'signin' | 'create') => {
    setExample(false)
    setChoice(c)
  }
  const close = () => {
    setChoice(null)
    if (asked) void navigate({ to: TAB_PATH[tab], replace: true })
  }
  const layout = pageOf({ cards, visitor: visitorOn && !session.isError, tab })
  // The page changes with the layout and the route; the card is always the second child, on every route and in both
  // layouts, so neither ever unmounts it. Every card can be closed ("Not now"), whatever the page under it.
  const page =
    layout === 'visitor' ? (
      <VisitorView inert={card !== null} tab={tab} example={example} onExample={() => setExample(true)} onExit={() => setExample(false)} onOpen={() => openCard('create')} onSignIn={() => openCard('signin')} />
    ) : layout === 'stats' ? (
      // Stats is public: while the session is read, or without an account, it shows every account added up.
      <StatsPage />
    ) : (
      <main className="page">
        <title>Mamoru</title>
        <TopNav />
        {/* otto/mamoru#520: a card closed while the visitor's page showed, then the flag went off: the two ways back. */}
        {cards && card === null && decided.current !== undefined && !session.isError ? (
          <section className="df-pointer" data-testid="cards-closed">
            <p>{visitorCopy.portfolio}</p>
            <span className="ex-note-acts">
              <button type="button" className="tr-btn" onClick={() => openCard('signin')}>
                {navCopy.signIn}
              </button>
              <button type="button" className="tr-btn dark" onClick={() => openCard('create')}>
                {visitorCopy.open}
              </button>
            </span>
          </section>
        ) : null}
        {session.isError ? (
          <p className="err">
            Mamoru did not answer.{' '}
            <button type="button" className="underline" onClick={() => void session.refetch()}>
              Try again
            </button>
          </p>
        ) : null}
      </main>
    )
  return (
    <>
      {page}
      {card === 'signin' ? (
        <SignIn key="signin" onDone={signedIn} onCreate={() => openCard('create')} onClose={close} />
      ) : card === 'create' ? (
        <Onboarding key="create" onSignIn={() => openCard('signin')} onClose={close} />
      ) : null}
    </>
  )
}

/** How long a new visitor's create card waits for /api/config before the flag counts as off (otto/mamoru#520). */
export const CONFIG_WAIT_MS = 1500

export type AuthCard = 'signin' | 'create' | null

/**
 * otto/mamoru#520: the card that opens by itself, decided once when the signed-out shell starts and then frozen. A returning
 * Stats: nothing, for anyone. Elsewhere a returning owner (?signin=true, a known passkey, a session that ended here, a deep
 * link): the sign-in card at once, in either layout. A new visitor: once the config is read or CONFIG_WAIT_MS passed, the create card when the
 * flag is off and none when it is on. `undefined`: not decided yet (asked again next render).
 */
export function autoCard(i: { returning: boolean; configSettled: boolean; visitor: boolean; tab: Tab }): AuthCard | undefined {
  // Stats is public: nothing opens there by itself, for anyone, and that decision is frozen like any other, so moving to
  // another tab later never opens a card by itself either.
  if (i.tab === 'stats') return null
  if (i.returning) return 'signin'
  if (!i.configSettled) return undefined
  return i.visitor ? null : 'create'
}

/** The card on screen: none without the signed-out shell (signed in, session failed); the account being approved keeps its card; else the visitor's last choice; else the one opened by itself. */
export function cardOf(i: { cards: boolean; creating: boolean; choice: AuthCard | undefined; decided: AuthCard | undefined }): AuthCard {
  if (!i.cards) return null
  if (i.creating) return 'create'
  if (i.choice !== undefined) return i.choice
  return i.decided ?? null
}

/** The page under the card: the route and the flag decide it, never the card. */
export function pageOf(i: { cards: boolean; visitor: boolean; tab: Tab }): 'visitor' | 'stats' | 'cards' {
  if (i.visitor && i.cards) return 'visitor'
  return i.tab === 'stats' ? 'stats' : 'cards'
}
