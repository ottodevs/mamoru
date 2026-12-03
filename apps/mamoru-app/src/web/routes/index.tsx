import { useNavigate, useSearch } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useSession } from '../api/queries.ts'
import { TopNav } from '../components/nav.tsx'
import { useTab, type Tab } from '../components/tabs.tsx'
import { ChainProvider } from '../lib/chain.tsx'
import { knownCredentials } from '../lib/signin.ts'
import { HomeView } from './home.tsx'
import { Onboarding } from './onboarding.tsx'
import { SignIn } from './signin.tsx'
import { StatsPage } from './stats.tsx'

/**
 * The tabs' layout (otto/mamoru#510): one instance across Portfolio, Positions, History and Stats. With a session that has
 * an account, Home on the tab the path names; without one, /stats is the public Stats and every other tab the three
 * cards, or the sign-in card for a returning owner.
 */
export function AppShell() {
  const tab: Tab = useTab() ?? 'portfolio'
  const session = useSession()
  const navigate = useNavigate()
  const accountKey = session.data?.accountKey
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
  const signin = (choice ?? opened.current) === 'signin'
  // The convention of every deep link without a session: "/?signin=true", the returning-owner card.
  useEffect(() => {
    if (deep && session.isSuccess && !accountKey) void navigate({ to: '/', search: { signin: true }, replace: true })
  }, [deep, session.isSuccess, accountKey, navigate])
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
  // Stats is public: while the session is read, or without an account, it shows every account added up.
  if (tab === 'stats') return <StatsPage />
  const signedIn = () => {
    setBoarding(false)
    setChoice(null)
    // A deep link (/positions, /history) stays where it was; "/" drops ?signin.
    if (tab === 'portfolio') void navigate({ to: '/', search: {}, replace: true })
  }
  return (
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
      {cards ? signin ? <SignIn onDone={signedIn} onCreate={() => setChoice('create')} /> : <Onboarding onSignIn={() => setChoice('signin')} /> : null}
    </main>
  )
}
