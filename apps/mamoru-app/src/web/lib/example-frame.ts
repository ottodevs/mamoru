// otto/mamoru#520: while a visitor looks at the example account, the account screens (HomeView, the top bar) are the
// real ones; this is the little they do differently, given by the visitor's page: its header (the greeting and OPEN
// ACCOUNT in place of the owner's actions), the example's notice under it, and SIGN IN in the top bar. Null for an
// account: nothing changes.
import { createContext, useContext, type ReactNode } from 'react'
import type { Tab } from '../components/tabs.tsx'

export type ExampleFrame = {
  /** The tab's header for the visitor. */
  head: (tab: Tab) => ReactNode
  /** The example's notice, under the header of Portfolio, Positions and History. */
  notice: ReactNode
  onSignIn: () => void
}

export const ExampleFrameContext = createContext<ExampleFrame | null>(null)

export function useExampleFrame(): ExampleFrame | null {
  return useContext(ExampleFrameContext)
}
