import { createRootRoute, createRoute, createRouter, lazyRouteComponent, redirect, type RouterHistory } from '@tanstack/react-router'
import { releaseScrollLocks } from './lib/scroll-lock.ts'
import { AppShell } from './routes/index.tsx'
import { NotFound, RootLayout } from './routes/root.tsx'

// otto/mamoru#595: every page but the tabs' shell is its own chunk, so the public /stats loads none of the account's code
// (passkeys, signing, wallets). The shell itself loads Home and the sign-in cards lazily (routes/index.tsx).
const footer = () => import('./routes/footer-pages.tsx')

// Client-only routes. The four tabs (otto/mamoru#510) share one layout, so switching tabs keeps the account's reads, an
// open dialog and a prepared signature: "/" is onboarding or the Portfolio, "/positions", "/history", and "/stats" (public
// without a session, spec 013). "/add" waits for the first deposit; "/lab" replays recorded fork runs.
export function buildRouter(history?: RouterHistory) {
  const rootRoute = createRootRoute({ component: RootLayout, notFoundComponent: NotFound })
  const home = () => {
    throw redirect({ to: '/', replace: true })
  }
  // The tab itself is read from the path by AppShell; the child routes only give each tab its URL.
  const tabs = createRoute({ getParentRoute: () => rootRoute, id: 'tabs', component: AppShell })
  const tab = (path: '/positions' | '/history' | '/stats') => createRoute({ getParentRoute: () => tabs, path, component: () => null })
  const routeTree = rootRoute.addChildren([
    tabs.addChildren([
      // ?signin=true opens on the returning-owner card: a deep link that found no session lands here.
      createRoute({ getParentRoute: () => tabs, path: '/', component: () => null, validateSearch: (s: Record<string, unknown>): { signin?: true } => (s.signin ? { signin: true } : {}) }),
      tab('/positions'),
      tab('/history'),
      tab('/stats'),
    ]),
    createRoute({ getParentRoute: () => rootRoute, path: '/portfolio', beforeLoad: home }),
    createRoute({ getParentRoute: () => rootRoute, path: '/add', component: lazyRouteComponent(() => import('./routes/add-money.tsx'), 'AddMoneyPage') }),
    // otto/mamoru#473: the footer's links, a page each.
    createRoute({ getParentRoute: () => rootRoute, path: '/how-it-works', component: lazyRouteComponent(footer, 'HowItWorksPage') }),
    createRoute({ getParentRoute: () => rootRoute, path: '/help', component: lazyRouteComponent(footer, 'HelpPage') }),
    createRoute({ getParentRoute: () => rootRoute, path: '/feedback', component: lazyRouteComponent(footer, 'SendFeedbackPage') }),
    // otto/mamoru#488: one-time support link, /support-signin#<token>.
    createRoute({ getParentRoute: () => rootRoute, path: '/support-signin', component: lazyRouteComponent(() => import('./routes/support-signin.tsx'), 'SupportSignInPage') }),
    // otto/mamoru#485: read-only /ops view link, /ops-view#<token>.
    createRoute({ getParentRoute: () => rootRoute, path: '/ops-view', component: lazyRouteComponent(() => import('./routes/ops-view.tsx'), 'OpsViewPage') }),
    // otto/mamoru#544: the component catalogue, beta only by owner decision (7 Dec 2026): the route and its chunk exist only in
    // the beta build (VITE_BETA=1, statically false in the production build, so the chunk is never emitted). Inside beta it
    // is still behind the /ops flag kitchen_sink (the route itself checks the session), and the API refuses the field off beta.
    ...(import.meta.env.VITE_BETA === '1'
      ? [createRoute({ getParentRoute: () => rootRoute, path: '/kitchen', component: lazyRouteComponent(() => import('./routes/kitchen.tsx'), 'KitchenRoute') })]
      : []),
    createRoute({ getParentRoute: () => rootRoute, path: '/lab', component: lazyRouteComponent(() => import('./lab/page.tsx'), 'LabPage') }),
    // otto/mamoru#492: the recovery-file bench, fixtures mode only (statically false in a build, so the chunk is never emitted).
    ...(import.meta.env.VITE_FIXTURES === '1'
      ? [
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/recovery-file', component: lazyRouteComponent(() => import('./lab/recovery-file-dev.tsx'), 'RecoveryFileDevPage') }),
          // otto/mamoru#493: the backup-owner bench, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/backup-owner', component: lazyRouteComponent(() => import('./lab/backup-owner-dev.tsx'), 'BackupOwnerDevPage') }),
          // otto/mamoru#495: the second-method onboarding step, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/second-method', component: lazyRouteComponent(() => import('./lab/second-method-dev.tsx'), 'SecondMethodDevPage') }),
          // otto/mamoru#496: the second-passkey-owner bench, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/second-passkey', component: lazyRouteComponent(() => import('./lab/second-passkey-dev.tsx'), 'SecondPasskeyDevPage') }),
          // otto/mamoru#544: the kitchen sink, every component with its variants and states, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/kitchen', component: lazyRouteComponent(() => import('./lab/kitchen.tsx'), 'KitchenPage') }),
          // otto/mamoru#512: the recovery file as guardian bench, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/guardian', component: lazyRouteComponent(() => import('./lab/guardian-dev.tsx'), 'GuardianDevPage') }),
          // otto/mamoru#617: the strategies stage, each scene by its address, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/strategies', component: lazyRouteComponent(() => import('./lab/strategies-dev.tsx'), 'StrategiesDevPage') }),
        ]
      : []),
    createRoute({ getParentRoute: () => rootRoute, path: '/onboarding', beforeLoad: home }),
    createRoute({ getParentRoute: () => rootRoute, path: '/dashboard', beforeLoad: home }),
  ])
  const router = createRouter({ routeTree, defaultPreload: false, scrollRestoration: true, ...(history ? { history } : {}) })
  // otto/mamoru#546: before the router records the page's scroll (onBeforeLoad, right after this), an open drawer or
  // dialog lets go of the page, so the real offset is recorded and the tab left behind closes its overlays.
  // Against the path of the load before, and not the event's `pathChanged`: until the first load has ended that one is true for
  // a load of the same path too (an address that drops its `?signin`), and it would close what the owner had just opened.
  let path: string | undefined
  router.subscribe('onBeforeNavigate', ({ fromLocation, toLocation }) => {
    const from = path ?? fromLocation?.pathname
    path = toLocation.pathname
    if (from !== undefined && from !== path) releaseScrollLocks()
  })
  return router
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof buildRouter>
  }
}
