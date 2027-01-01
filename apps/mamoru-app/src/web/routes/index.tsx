import { useNavigate, useSearch } from '@tanstack/react-router'
import { Suspense, useEffect, useRef, useState } from 'react'
import { useConfig, useSession, visitorExampleOn } from '../api/queries.ts'
import { navCopy, TopNav } from '../components/nav.tsx'
import { TAB_PATH, tabOf, useTab, type Tab } from '../components/tabs.tsx'
import { VisitorView, visitorCopy } from '../components/visitor.tsx'
import { ChainProvider } from '../lib/chain.tsx'
import { fromKept, hasKept, settleKept } from '../lib/kept.ts'
import { lazyPreload, whenIdle } from '../lib/lazy.tsx'
import { knownCredentials } from '../lib/passkey-sign.ts'
import { StatsPage } from './stats.tsx'

// otto/mamoru#595: Home and the two cards are chunks of their own, so the public /stats paints without the account's code
// (passkeys, signing, wallets). On any other tab the one this browser most likely needs is asked for as this module loads,
// beside the session read, so it waits for no extra round trip: a browser that used a passkey here before gets Home and
// the sign-in card at once. A new visitor's create card loads once the page is idle: evaluated at once, it held the first
// taps (the Stats tab) for half a second on a slow phone. Anything else loads when it is first shown.
const HomeView = lazyPreload(() => import('./home.tsx').then((m) => m.HomeView))
const Onboarding = lazyPreload(() => import('./onboarding.tsx').then((m) => m.Onboarding))
const SignIn = lazyPreload(() => import('./signin.tsx').then((m) => m.SignIn))
if (typeof location !== 'undefined' && tabOf(location.pathname) !== 'stats') {
  if (knownCredentials().length > 0 || hasKept()) for (const c of [HomeView, SignIn]) void c.preload().catch(() => undefined)
  else whenIdle(() => void Onboarding.preload().catch(() => undefined))
}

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
  // otto/mamoru#682: this visit's own session decides whether what the browser kept still stands.
  useEffect(() => {
    if (session.isSuccess && !fromKept('session', session.dataUpdatedAt)) settleKept(session.data ?? null)
  }, [session.isSuccess, session.data, session.dataUpdatedAt])
  // A returning owner: the link said so, this browser used a passkey here before, or the session ended while Home was open.
  const [known] = useState(() => knownCredentials().length > 0)
  const had = useRef(false)
  const cards = boarding || (session.isSuccess && !accountKey)
  // A deep link into the account (/positions, /history) that found no session is a returning owner: the sign-in card.
  const deep = tab === 'positions' || tab === 'history'
  // otto/mamoru#520: the config read, or CONFIG_WAIT_MS without an answer (then the flag counts as off).
  const [waited, setWaited] = useState(false)
  useEffect(() => {
    if (!config.isPending) return
    const t = setTimeout(() => setWaited(true), CONFIG_WAIT_MS)
    return () => clearTimeout(t)
  }, [config.isPending])
  const configSettled = !config.isPending || waited
  const layout = pageOf({ cards, visitor: visitorOn && !session.isError, tab })
  // otto/mamoru#520: one auth card, one slot on every route and in both layouts (see cardOf). Flag off it opens exactly as
  // before: decided once when the cards start (`opened`), none on Stats. Flag on: decided once too (`visitorAuto`, none on
  // Stats, the sign-in card for a returning owner), else only the visitor's own actions (`choice`) open or change it. A card
  // on screen when the layout changes (the config arriving, flipping or failing) is kept as the visitor's.
  const opened = useRef<'signin' | 'create' | null>(null)
  const auto = useRef<AuthCard | undefined>(undefined)
  const [choice, setChoice] = useState<AuthCard | undefined>(undefined)
  const prev = useRef<{ layout: typeof layout; card: AuthCard }>({ layout, card: null })
  // A card that was on screen with the visitor's page keeps its way out ("Not now") whatever page is under it now.
  const closable = useRef(false)
  const visitorSeen = useRef(false)
  if (!cards) {
    opened.current = null
    auto.current = undefined
    closable.current = false
  }
  const returning = asked || known || had.current || deep
  if (cards && opened.current === null) opened.current = returning ? 'signin' : 'create'
  if (cards && auto.current === undefined) auto.current = visitorAutoCard({ returning, tab })
  // Carried only across a flip between the visitor's page and the flag-off pages (the config arriving, turning or failing),
  // never across a route change inside one of them.
  const carried = (prev.current.layout === 'visitor') !== (layout === 'visitor') ? prev.current.card : null
  const card = cardOf({ cards, creating: boarding && !!accountKey, choice, carried, layout, tab, configSettled, opened: opened.current, visitorAuto: auto.current ?? null, visitorSeen: visitorSeen.current || layout === 'visitor' })
  if (carried !== null && choice === undefined && cards) setChoice(carried)
  prev.current = { layout, card }
  if (layout === 'visitor') visitorSeen.current = true
  if (layout === 'visitor' && card !== null) closable.current = true
  // Any auth transition (signed in, session failed, signed out) ends the visitor's choice with the cards.
  useEffect(() => {
    if (!cards) setChoice(undefined)
  }, [cards])
  // Flag off, as before: every deep link without a session goes to "/?signin=true", the returning-owner card. Only once the
  // config is read (or CONFIG_WAIT_MS passed) and says off, and never after the visitor's page showed, so a visitor never
  // loses the tab the link named. The card is already open and stays (same slot).
  useEffect(() => {
    if (deep && session.isSuccess && !accountKey && configSettled && !visitorOn && !visitorSeen.current) void navigate({ to: '/', search: { signin: true }, replace: true })
  }, [deep, session.isSuccess, accountKey, configSettled, visitorOn, navigate])
  // otto/mamoru#201: one dashboard, no chain switch. The owner never picks a chain: each position names its own.
  // The session's account (Base) is the one on screen; the sleeve plumbing (#67) stays for the automatic split.
  const sleeve = (session.data?.sleeves ?? []).find((s) => s.accountKey === accountKey)
  if (accountKey && !cards) {
    had.current = true
    return (
      <ChainProvider chainId={sleeve?.chainId}>
        {/* While Home's chunk loads: on Stats the public page goes on showing (as while the session was read), elsewhere nothing. */}
        <Suspense fallback={tab === 'stats' ? <StatsPage /> : null}>
          <HomeView key={accountKey} accountKey={accountKey} tab={tab} />
        </Suspense>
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
  // The page changes with the layout and the route; the card is always the second child, on every route and in both
  // layouts, so neither ever unmounts it. "Not now" only for a card opened with the visitor's page (flag off: as before).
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
        {/* otto/mamoru#520: a card closed with "Not now" (flag on), then the flag went off: the two ways back. Never flag off alone. */}
        {cards && card === null && choice === null && !session.isError ? (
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
      <Suspense fallback={null}>
        {card === 'signin' ? (
          <SignIn key="signin" onDone={signedIn} onCreate={() => openCard('create')} onClose={closable.current ? close : undefined} />
        ) : card === 'create' ? (
          <Onboarding key="create" onSignIn={() => openCard('signin')} onClose={closable.current ? close : undefined} />
        ) : null}
      </Suspense>
    </>
  )
}

/** How long a new visitor's create card waits for /api/config before the flag counts as off (otto/mamoru#520). */
export const CONFIG_WAIT_MS = 1500

export type AuthCard = 'signin' | 'create' | null

/**
 * otto/mamoru#520, flag on: the card that opens by itself, decided once when the signed-out shell starts and then frozen.
 * Stats (public): none, for anyone, and frozen so that moving to another tab never opens one by itself. Elsewhere, a
 * returning owner (?signin=true, a known passkey, a session that ended here, a deep link): the sign-in card; a new visitor:
 * none (OPEN ACCOUNT and SIGN IN open them).
 */
export function visitorAutoCard(i: { returning: boolean; tab: Tab }): AuthCard {
  if (i.tab === 'stats') return null
  return i.returning ? 'signin' : null
}

/**
 * The card on screen. None outside the signed-out shell; the account being approved keeps its card; then the visitor's own
 * choice; then a card carried over a switch between the visitor's page and the flag-off pages (kept as theirs). Flag off
 * throughout, Stats comes first: no card there, ever. Flag on: the frozen visitorAutoCard. Flag off (or the
 * config not read), exactly as before #520: none on Stats, else the card decided when the cards started (`opened`); a new
 * visitor's create card only once the config is read or CONFIG_WAIT_MS passed, so it does not flash before the visitor's page.
 */
export function cardOf(i: {
  cards: boolean
  creating: boolean
  choice: AuthCard | undefined
  carried: AuthCard
  layout: 'visitor' | 'stats' | 'cards'
  tab: Tab
  configSettled: boolean
  opened: 'signin' | 'create' | null
  visitorAuto: AuthCard
  /** The visitor's page has shown in this shell (the flag was on at some point). */
  visitorSeen: boolean
}): AuthCard {
  if (!i.cards) return null
  // Flag off throughout, as before #520: public Stats never has a card, whatever was chosen or open on another tab (Back
  // from Portfolio to Stats included). With the flag on at some point, a card the visitor opened stays over Stats.
  if (i.tab === 'stats' && i.layout !== 'visitor' && !i.visitorSeen) return null
  if (i.creating) return 'create'
  if (i.choice !== undefined) return i.choice
  if (i.carried !== null) return i.carried
  if (i.layout === 'visitor') return i.visitorAuto
  if (i.tab === 'stats') return null
  if (i.opened === 'signin') return 'signin'
  return i.configSettled ? 'create' : null
}

/** The page under the card: the route and the flag decide it, never the card. */
export function pageOf(i: { cards: boolean; visitor: boolean; tab: Tab }): 'visitor' | 'stats' | 'cards' {
  if (i.visitor && i.cards) return 'visitor'
  return i.tab === 'stats' ? 'stats' : 'cards'
}
