import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useConfig, useSession, visitorExampleOn } from '../api/queries.ts'
import { TopNav } from '../components/nav.tsx'
import { TAB_PATH, useTab, type Tab } from '../components/tabs.tsx'
import { VisitorView } from '../components/visitor.tsx'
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
  const [choice, setChoice] = useState<'signin' | 'create' | null>(null)
  const cards = boarding || (session.isSuccess && !accountKey)
  // Decided when the cards open and kept: creating an account must not flip the cards to the sign-in card.
  const opened = useRef<'signin' | 'create' | null>(null)
  if (!cards) opened.current = null
  // A deep link into the account (/positions, /history) that found no session is a returning owner: the sign-in card.
  const deep = tab === 'positions' || tab === 'history'
  if (cards && opened.current === null) opened.current = asked || known || had.current || deep ? 'signin' : 'create'
  // The convention of every deep link without a session used to be a redirect to "/?signin=true". otto/mamoru#520: the
  // sign-in card opens over the tab the link named instead, so the URL is never lost while the config is still read.
  // otto/mamoru#520: SIGN IN from a footer page lands on "/?signin=true": `opened` is the sign-in card, over the visitor's
  // page. Nothing here reacts to the config: an open card changes only by the visitor's own choice (see shellCard).
  const [closed, setClosed] = useState(false)
  // otto/mamoru#520: the create card for a new visitor waits for the config (at most CONFIG_WAIT_MS, then the flag is off),
  // so it does not open only to close when the visitor's page arrives. The sign-in card never waits.
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    if (!config.isPending) return
    const t = setTimeout(() => setWaited(true), CONFIG_WAIT_MS)
    return () => clearTimeout(t)
  }, [config.isPending])
  // The card on screen last render: a layout switch (the config arriving) keeps it, with its state.
  const shown = useRef<AuthCard>(null)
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
    setChoice(null)
    setClosed(false)
    setExample(false)
    // A deep link (/positions, /history) stays where it was; "/" drops ?signin.
    if (tab === 'portfolio') void navigate({ to: '/', search: {}, replace: true })
  }
  const openCard = (c: 'signin' | 'create') => {
    setExample(false)
    setClosed(false)
    setChoice(c)
  }
  const close = () => {
    setClosed(true)
    setChoice(null)
    if (asked) void navigate({ to: TAB_PATH[tab], replace: true })
  }
  const { layout, card } = shellCard({ cards, visitor: visitorOn && !session.isError, configSettled: !config.isPending || waited, tab, choice, opened: opened.current, closed, creating: boarding && !!accountKey, shown: shown.current })
  shown.current = card
  const visitor = layout === 'visitor'
  // The page changes with the layout; the card is always the second child, so the config arriving never unmounts it.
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
        <SignIn key="signin" onDone={signedIn} onCreate={() => (visitor ? openCard('create') : setChoice('create'))} onClose={visitor ? close : undefined} />
      ) : card === 'create' ? (
        <Onboarding key="create" onSignIn={() => (visitor ? openCard('signin') : setChoice('signin'))} onClose={visitor ? close : undefined} />
      ) : null}
    </>
  )
}

/** How long a new visitor's create card waits for /api/config before the flag counts as off (otto/mamoru#520). */
export const CONFIG_WAIT_MS = 1500

export type AuthCard = 'signin' | 'create' | null

/**
 * otto/mamoru#520: which page and which card the signed-out shell shows. Pure, so the race between the session and the
 * config can be tested step by step. Flag off (or config not read): the cards as before, the returning owner's sign-in card
 * at once, a new visitor's create card once the config is read or CONFIG_WAIT_MS passed. Flag on: the visitor's tabs, a card
 * only when asked for, for a returning owner, or when one was already on screen. In both layouts a card on screen (`shown`)
 * changes only by the visitor's choice: the config arriving, flipping or failing never unmounts or replaces it.
 */
export function shellCard(i: {
  cards: boolean
  visitor: boolean
  configSettled: boolean
  tab: Tab
  choice: AuthCard
  opened: AuthCard
  closed: boolean
  /** The account was just created and its approval is under way: its card stays whatever happens. */
  creating: boolean
  shown: AuthCard
}): { layout: 'visitor' | 'stats' | 'cards'; card: AuthCard } {
  if (i.visitor && i.cards) {
    const card = i.creating ? 'create' : i.closed ? null : (i.choice ?? i.shown ?? (i.opened === 'signin' ? 'signin' : null))
    return { layout: 'visitor', card }
  }
  if (i.tab === 'stats') return { layout: 'stats', card: null }
  if (!i.cards) return { layout: 'cards', card: null }
  // An open card (the visitor's choice, or the one on screen) stays whatever the config says; else as before.
  return { layout: 'cards', card: i.creating ? 'create' : (i.choice ?? i.shown ?? (i.opened === 'signin' ? 'signin' : i.configSettled ? 'create' : null)) }
}
