// otto/mamoru#520: while a visitor looks at the example account, the account screens (HomeView, the top bar) are the
// real ones; this is the little they do differently, given by the visitor's page: the example's banner with OPEN
// ACCOUNT (the only action; the tabs' headers carry none) and SIGN IN in the top bar. Null for an account.
import { createContext, useContext, type ReactNode } from 'react'

export type ExampleFrame = {
  /** The example's banner (the sign banner's design), with OPEN ACCOUNT: in place of a signature, above the tab. */
  banner: ReactNode
  onSignIn: () => void
  /** otto/mamoru#520 r3 (Ot and Rowan, 8 Dec): the example shows no calendar date, so its made-up figures are never read
   * against the market of those days. Every date reads as the day of the example's life ("Day 12") from this instant. */
  opened: number
}

export const ExampleFrameContext = createContext<ExampleFrame | null>(null)

export function useExampleFrame(): ExampleFrame | null {
  return useContext(ExampleFrameContext)
}

const DAY_MS = 86_400_000
const utcDay = (t: number) => Math.floor(t / DAY_MS)

/** The example's day of life of a day ("2026-11-20") or an instant (ISO), counting the opening day as Day 1. */
export function exampleDay(opened: number, at: string): number {
  const t = Date.parse(/^\d{4}-\d{2}-\d{2}$/.test(at) ? `${at}T00:00:00Z` : at)
  return Number.isNaN(t) ? 1 : Math.max(1, utcDay(t) - utcDay(opened) + 1)
}

export const exampleDayCopy = {
  day: (n: number) => `Day ${n}`,
  /** "since" + this, for Day 1. */
  opening: 'opening',
}

/**
 * How a screen writes a day: the calendar date on an account, the example's day of life on the example.
 * `label` is the date label the screen uses everywhere else; `at` is the day or instant it labels.
 */
export function useDayLabel(): (at: string, label: string) => string {
  const frame = useExampleFrame()
  return frame ? (at) => exampleDayCopy.day(exampleDay(frame.opened, at)) : (_at, label) => label
}

/** "since 8 Nov" on an account; "since Day 24", or "since opening" for Day 1, on the example. */
export function useSinceLabel(): (at: string, label: string) => string {
  const frame = useExampleFrame()
  if (!frame) return (_at, label) => label
  return (at) => {
    const n = exampleDay(frame.opened, at)
    return n === 1 ? exampleDayCopy.opening : exampleDayCopy.day(n)
  }
}
