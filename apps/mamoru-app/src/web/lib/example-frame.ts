// otto/mamoru#520: while a visitor looks at the example account, the account screens (HomeView, the top bar) are the
// real ones; this is the little they do differently, given by the visitor's page: the example's banner with OPEN
// ACCOUNT (the only action; the tabs' headers carry none) and SIGN IN in the top bar. Null for an account.
import { createContext, useContext, type ReactNode } from 'react'

export type ExampleFrame = {
  /** The example's banner (the sign banner's design), with OPEN ACCOUNT: in place of a signature, above the tab. */
  banner: ReactNode
  onSignIn: () => void
}

export const ExampleFrameContext = createContext<ExampleFrame | null>(null)

export function useExampleFrame(): ExampleFrame | null {
  return useContext(ExampleFrameContext)
}
