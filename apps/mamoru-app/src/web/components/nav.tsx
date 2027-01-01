// The app's sections (spec 013, otto/mamoru#510): Portfolio at "/", Positions, History and Stats, one URL each. Desktop:
// one bar at the top, the mark (to the landing), the tabs, and LOG OUT at the right end when signed in. Phone: the top bar
// keeps the mark and LOG OUT; the tabs are a fixed bar at the bottom (components/tabs.tsx).
// otto/mamoru#545, behind the /ops flag settings_menu: SETTINGS takes LOG OUT's place, on every width (Log out is inside).
import { useIsFetching } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { Suspense, useEffect, useRef, type ReactNode } from 'react'
import { useConfig, useSession, visitorExampleOn } from '../api/queries.ts'
import { useExampleFrame } from '../lib/example-frame.ts'
import { fromKept } from '../lib/kept.ts'
import { lazyPreload, whenIdle } from '../lib/lazy.tsx'
import { shortAddress } from '../lib/passkey.ts'
import { connectionNow, preloadSigningCode, shouldPreload } from '../lib/signing-code.ts'
import { logOutCopy, useLogOut } from '../lib/use-log-out.ts'
import { BottomBar, MainTabs, tabsFor, type TabDots } from './tabs.tsx'
import { Brand, LogOutIcon } from './ui.tsx'
import '../stats.css'

// otto/mamoru#595: SETTINGS and the security panel carry the account's signing code; only a signed-in bar loads them, so
// the public Stats (and every signed-out page) never does.
const SettingsMenu = lazyPreload(() => import('./settings-menu.tsx').then((m) => m.SettingsMenu))
const SecurityPanelHost = lazyPreload(() => import('./account-security.tsx').then((m) => m.SecurityPanelHost))

/** otto/mamoru#473: the mark goes to the landing. */
export const LANDING_URL = 'https://mamoru.lol'

export const navCopy = {
  ...logOutCopy,
  signIn: 'Sign in',
  // otto/mamoru#531, behind the /ops flag signin_env_hint.
  env: { prod: 'Production', beta: 'Beta' },
}

/** LOG OUT in the top bar (otto/mamoru#473): ends the session on this device (lib/use-log-out.ts). */
export function LogOut() {
  const out = useLogOut()
  return (
    <button type="button" className="log-out" onClick={() => out.mutate()} disabled={out.isPending} aria-busy={out.isPending || undefined} data-testid="log-out">
      <LogOutIcon />
      {navCopy.logOut}
    </button>
  )
}

/**
 * The top bar of every tab and the footer pages. `live` sits before LOG OUT (the sync pill); `dots` mark POSITIONS and
 * HISTORY. otto/mamoru#520, with the /ops flag visitor_example: signed out, the four tabs and SIGN IN where LOG OUT is;
 * `onSignIn` opens the sign-in card in place, else SIGN IN links to it.
 */
export function TopNav({ live, dots, onSignIn, inert = false }: { live?: ReactNode; dots?: TabDots; onSignIn?: () => void; /** otto/mamoru#520: a card is open over the page; the bottom bar (outside the page) goes inert with it. */ inert?: boolean }) {
  const session = useSession()
  const configRead = useConfig()
  const config = configRead.data
  // otto/mamoru#520: the visitor's example account has the account's screens and the visitor's top bar (SIGN IN).
  const example = useExampleFrame()
  const accountKey = example ? undefined : session.data?.accountKey
  const visitor = !!example || (visitorExampleOn(configRead) && session.isSuccess && !accountKey)
  const tabs = tabsFor(!!accountKey, visitor)
  if (example) {
    live = undefined
    onSignIn = example.onSignIn
  }
  // otto/mamoru#531: with signin_env_hint on for this host, the signed-in account and its environment, before LOG OUT.
  const envHint = config?.envHint
  const address = accountKey ? session.data?.address : undefined
  // otto/mamoru#493, behind the /ops flag account_security: the security panel, mounted once here (every tab has this bar).
  const security = !!accountKey && session.data?.accountSecurity === true && !fromKept('session', session.dataUpdatedAt)
  // otto/mamoru#632: the signing screens' code (with the Security panel four chunks: account security, guardian, signers and the
  // panel; with the recovery band alone, the first) arrives while the app is idle, once the first reads have settled, never signed
  // out, for an /ops view or on a saver's or 2g connection, and only for an account that has a screen that needs it. A screen that opens before it landed loads it itself (use-signing-code.ts).
  const fetching = useIsFetching()
  const needsCode = session.data?.readOnly !== true && (security || session.data?.recoveryAlertBanner === true)
  // Asked for once per account and scope: a chunk that is gone (a deploy) is not asked for again with every poll, only by its screen.
  const preloaded = useRef(new Set<string>())
  const header = useRef<HTMLElement>(null)
  const scope = `${accountKey ?? ''}:${security}`
  useEffect(() => {
    if (preloaded.current.has(scope) || !shouldPreload({ accountKey, needed: needsCode, fetching, ...connectionNow() })) return
    return whenIdle(() => {
      preloaded.current.add(scope)
      void preloadSigningCode(security)
      if (security) void SecurityPanelHost.preload().catch(() => undefined)
    })
  }, [scope, accountKey, needsCode, security, fetching])
  return (
    <>
      <header ref={header} className="top-nav">
        <Brand site={LANDING_URL} />
        <MainTabs tabs={tabs} dots={dots} />
        <div className="top-nav-end">
          {live}
          {envHint && address ? (
            <span className="nav-account" data-testid="nav-account" data-env={envHint}>
              <span>{shortAddress(address)}</span>
              <span className="nav-sep"> · </span>
              <span className="nav-env">{navCopy.env[envHint]}</span>
            </span>
          ) : null}
          {accountKey ? (
            session.data?.settingsMenu ? (
              <Suspense fallback={null}>
                <SettingsMenu accountKey={accountKey} canLock={session.data.readOnly !== true} {...(security ? { security: { address: session.data.address, passkeyBackup: session.data.passkeyBackup } } : {})} />
              </Suspense>
            ) : (
              <LogOut />
            )
          ) : null}
          {visitor ? (
            onSignIn ? (
              <button type="button" className="log-out" onClick={onSignIn} data-testid="nav-signin" data-example-allow="">
                {navCopy.signIn}
              </button>
            ) : (
              <Link to="/" search={{ signin: true }} className="log-out" data-testid="nav-signin">
                {navCopy.signIn}
              </Link>
            )
          ) : null}
        </div>
      </header>
      <BottomBar tabs={tabs} dots={dots} inert={inert} header={header} />
      {security && accountKey ? (
        <Suspense fallback={null}>
          <SecurityPanelHost accountKey={accountKey} address={session.data?.address} passkeyBackup={session.data?.passkeyBackup} readOnly={session.data?.readOnly === true} />
        </Suspense>
      ) : null}
    </>
  )
}
