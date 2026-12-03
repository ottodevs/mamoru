import { createRootRoute, createRoute, createRouter, lazyRouteComponent, redirect, type RouterHistory } from '@tanstack/react-router'
import { AddMoneyPage } from './routes/add-money.tsx'
import { HelpPage, HowItWorksPage, SendFeedbackPage } from './routes/footer-pages.tsx'
import { IndexPage } from './routes/index.tsx'
import { NotFound, RootLayout } from './routes/root.tsx'
import { StatsPage } from './routes/stats.tsx'
import { SupportSignInPage } from './routes/support-signin.tsx'

// Client-only routes. "/" is onboarding or Home (the Portfolio); "/stats" is the public Stats (spec 013); "/add" waits for the first deposit; "/lab" replays recorded fork runs.
export function buildRouter(history?: RouterHistory) {
  const rootRoute = createRootRoute({ component: RootLayout, notFoundComponent: NotFound })
  const home = () => {
    throw redirect({ to: '/', replace: true })
  }
  const routeTree = rootRoute.addChildren([
    // ?signin=true opens on the returning-owner card: a deep link that found no session lands here.
    createRoute({ getParentRoute: () => rootRoute, path: '/', component: IndexPage, validateSearch: (s: Record<string, unknown>): { signin?: true } => (s.signin ? { signin: true } : {}) }),
    createRoute({ getParentRoute: () => rootRoute, path: '/add', component: AddMoneyPage }),
    createRoute({ getParentRoute: () => rootRoute, path: '/stats', component: StatsPage }),
    // otto/mamoru#473: the footer's links, a page each.
    createRoute({ getParentRoute: () => rootRoute, path: '/how-it-works', component: HowItWorksPage }),
    createRoute({ getParentRoute: () => rootRoute, path: '/help', component: HelpPage }),
    createRoute({ getParentRoute: () => rootRoute, path: '/feedback', component: SendFeedbackPage }),
    // otto/mamoru#488: one-time support link, /support-signin#<token>.
    createRoute({ getParentRoute: () => rootRoute, path: '/support-signin', component: SupportSignInPage }),
    createRoute({ getParentRoute: () => rootRoute, path: '/lab', component: lazyRouteComponent(() => import('./lab/page.tsx'), 'LabPage') }),
    // otto/mamoru#492: the recovery-file bench, fixtures mode only (statically false in a build, so the chunk is never emitted).
    ...(import.meta.env.VITE_FIXTURES === '1'
      ? [
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/recovery-file', component: lazyRouteComponent(() => import('./lab/recovery-file-dev.tsx'), 'RecoveryFileDevPage') }),
          // otto/mamoru#493: the backup-owner bench, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/backup-owner', component: lazyRouteComponent(() => import('./lab/backup-owner-dev.tsx'), 'BackupOwnerDevPage') }),
          // otto/mamoru#495: the second-method onboarding step, same rule.
          createRoute({ getParentRoute: () => rootRoute, path: '/dev/second-method', component: lazyRouteComponent(() => import('./lab/second-method-dev.tsx'), 'SecondMethodDevPage') }),
        ]
      : []),
    createRoute({ getParentRoute: () => rootRoute, path: '/onboarding', beforeLoad: home }),
    createRoute({ getParentRoute: () => rootRoute, path: '/dashboard', beforeLoad: home }),
  ])
  return createRouter({ routeTree, defaultPreload: false, scrollRestoration: true, ...(history ? { history } : {}) })
}

declare module '@tanstack/react-router' {
  interface Register {
    router: ReturnType<typeof buildRouter>
  }
}
