// otto/mamoru#510 (prototype v24/v24b, approved 3 Dec): the signed-in app is four tabs, PORTFOLIO · POSITIONS · HISTORY ·
// STATS, one URL each. Every tab has the same frame: recovery-kit band, NEEDS YOUR SIGNATURE band, a header (title, one
// line, ADD CAPITAL · WITHDRAW at the same place) and the footer; on a phone the tabs are a fixed bar at the bottom.
import { Link, useNavigate, useRouterState } from '@tanstack/react-router'
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { afterPaint, placeMark, useTabMoves } from '../lib/tab-moves.ts'
import { TopActions } from './top-row.tsx'
import '../tabs.css'

export type Tab = 'portfolio' | 'positions' | 'history' | 'stats'

export const TAB_PATH = { portfolio: '/', positions: '/positions', history: '/history', stats: '/stats' } as const satisfies Record<Tab, string>

export const tabCopy: Record<Tab, { label: string; title: string; sub: string }> = {
  portfolio: { label: 'Portfolio', title: 'Portfolio', sub: 'Your money with Mamoru' },
  positions: { label: 'Positions', title: 'Positions', sub: 'Where your money is working right now.' },
  history: { label: 'History', title: 'History', sub: 'Everything Mamoru did with your money.' },
  stats: { label: 'Stats', title: 'Stats', sub: 'Every Mamoru account, added up.' },
}

/** What a dot next to a tab says to a screen reader. */
export const dotCopy = { positions: 'money moving', history: 'new' }

/** The tab a path opens; null for a page that is not a tab (footer pages, /add, /lab). */
export function tabOf(path: string): Tab | null {
  const p = path.replace(/\/+$/, '') || '/'
  if (p === '/' || p === '/portfolio') return 'portfolio'
  if (p === '/positions') return 'positions'
  if (p === '/history') return 'history'
  if (p === '/stats') return 'stats'
  return null
}

export function useTab(): Tab | null {
  return tabOf(useRouterState({ select: (s) => s.location.pathname }))
}

export type TabDots = Partial<Record<'positions' | 'history', boolean>>

/**
 * Signed in: the four tabs. Signed out: Portfolio (the sign-in) and the public Stats; with the /ops flag visitor_example
 * (otto/mamoru#520), the four tabs as well.
 */
export function tabsFor(signedIn: boolean, visitor = false): Tab[] {
  return signedIn || visitor ? ['portfolio', 'positions', 'history', 'stats'] : ['portfolio', 'stats']
}

function Dot({ tab }: { tab: 'positions' | 'history' }) {
  return (
    <i className="tab-dot" data-testid={`dot-${tab}`}>
      <span className="sr-only">, {dotCopy[tab]}</span>
    </i>
  )
}

const ICON: Record<Tab, string> = {
  portfolio: 'M3 20h18M5 16l4-5 4 3 6-8',
  positions: 'M12 3 3 8l9 5 9-5-9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5',
  history: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0z',
  stats: 'M5 20V11M10 20V5M15 20v-7M20 20V8',
}

/**
 * otto/mamoru#634: the one line of a bar, which goes from tab to tab. Without it (before the page runs) each tab has its own line.
 */
function Mark({ here, tabs }: { here: Tab | null; tabs: Tab[] }) {
  const ref = useRef<HTMLElement>(null)
  const [on, setOn] = useState(false)
  useLayoutEffect(() => setOn(here !== null), [here])
  useLayoutEffect(() => {
    const mark = ref.current
    const nav = mark?.parentElement
    if (!mark || !nav) return
    // The bar appeared, or changed its size or its tabs: the line is there at once, it does not travel.
    const jump = () => {
      mark.style.transition = 'none'
      placeMark(nav)
      void mark.offsetWidth
      mark.style.transition = ''
    }
    jump()
    let width = nav.offsetWidth
    const watch = new ResizeObserver(() => {
      if (nav.offsetWidth === width) return
      width = nav.offsetWidth
      jump()
    })
    watch.observe(nav)
    return () => watch.disconnect()
  }, [on, tabs.join()])
  useLayoutEffect(() => {
    if (ref.current?.parentElement) placeMark(ref.current.parentElement)
  }, [here])
  return on ? <i ref={ref} className="tab-mark" aria-hidden="true" /> : null
}

/**
 * Opens a tab one frame later: the page of a tab is drawn in one go, and nothing else moves meanwhile unless it had left before.
 */
function useOpenTab(nav: RefObject<HTMLElement | null>, here: Tab | null) {
  const navigate = useNavigate()
  const callOff = useRef<() => void>(undefined)
  const later = useRef<ReturnType<typeof setTimeout>>(undefined)
  const stop = () => {
    callOff.current?.()
    clearTimeout(later.current)
  }
  useEffect(() => stop, [])
  useEffect(() => () => clearTimeout(later.current), [here])
  const mark = (to?: Tab) => nav.current && placeMark(nav.current, to, 1)
  const open = (to: Tab) => {
    stop()
    mark(to)
    callOff.current = afterPaint(() => void navigate({ to: TAB_PATH[to] }))
    // A tab that did not open after all gives the mark back.
    later.current = setTimeout(mark, 1000)
  }
  const click = (e: MouseEvent, to: Tab) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
    // The tab that is open is the link's own.
    if (to === here) return void (stop(), mark())
    e.preventDefault()
    open(to)
  }
  return { open, click }
}

/** The tabs as text links in the top bar (desktop). */
export function MainTabs({ tabs, dots = {} }: { tabs: Tab[]; dots?: TabDots }) {
  const here = useTab()
  const nav = useRef<HTMLElement>(null)
  const { click } = useOpenTab(nav, here)
  return (
    <nav ref={nav} className="main-tabs" aria-label="Main">
      {tabs.map((t) => (
        <Link key={t} to={TAB_PATH[t]} onClick={(e) => click(e, t)} aria-current={here === t ? 'page' : undefined} data-tab={t}>
          {tabCopy[t].label}
          {(t === 'positions' || t === 'history') && dots[t] ? <Dot tab={t} /> : null}
        </Link>
      ))}
      <Mark here={here} tabs={tabs} />
    </nav>
  )
}

/**
 * The same tabs as a fixed bar at the bottom of a phone screen: icon and label. otto/mamoru#542: it is rendered into
 * <body>, outside the page, so no ancestor (the page's entrance animation leaves a transform in effect) can become the
 * containing block of `position: fixed` and carry the bar along with the scroll. No document (static render): in place.
 */
export function BottomBar({ tabs, dots = {}, inert = false, header }: { tabs: Tab[]; dots?: TabDots; inert?: boolean; /** The top bar, which is in the page: without it a swipe there changes no tab. */ header?: RefObject<HTMLElement | null> }) {
  const bar = <BottomBarNav tabs={tabs} dots={dots} inert={inert} header={header} />
  return typeof document === 'undefined' ? bar : createPortal(bar, document.body)
}

function BottomBarNav({ tabs, dots, inert, header }: { tabs: Tab[]; dots: TabDots; inert: boolean; header: RefObject<HTMLElement | null> | undefined }) {
  const here = useTab()
  const bar = useRef<HTMLElement>(null)
  const { open, click } = useOpenTab(bar, here)
  useTabMoves(header, bar, tabs, here, inert, open)
  return (
    <nav ref={bar} className="tab-bar" aria-label="Main" data-testid="tab-bar" inert={inert || undefined}>
      {tabs.map((t) => (
        <Link key={t} to={TAB_PATH[t]} onClick={(e) => click(e, t)} aria-current={here === t ? 'page' : undefined} data-tab={t}>
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d={ICON[t]} />
          </svg>
          <span>{tabCopy[t].label}</span>
          {(t === 'positions' || t === 'history') && dots[t] ? <Dot tab={t} /> : null}
        </Link>
      ))}
      <Mark here={here} tabs={tabs} />
    </nav>
  )
}

/**
 * The header of a tab: its title and line on the left, ADD CAPITAL · WITHDRAW on the right (under it on a phone). The row
 * keeps one height on every tab, actions or not, so switching tabs moves nothing.
 */
export function TabHead({ tab, actions = null, title, sub, doing, still = false, end = null }: {
  tab: Tab
  actions?: { onAdd: () => void; onWithdraw: (() => void) | null; addOff: boolean; withdrawOff: boolean; report?: ReactNode } | null
  /** otto/mamoru#520: the visitor's Portfolio greets instead of naming the tab. */
  title?: string
  sub?: string
  /** otto/mamoru#682: what is on its way, in the place of `sub`: one line for the other, so nothing under it moves. Null: nothing now; left out where nothing ever is. */
  doing?: string | null
  /** otto/mamoru#692: that line says how the account is, and nothing is going on: no dot beside it. */
  still?: boolean
  /** otto/mamoru#520: the visitor's one action (OPEN ACCOUNT), where ADD CAPITAL · WITHDRAW sit for an owner. */
  end?: ReactNode
}) {
  return (
    <header className="tab-head" data-testid="tab-head" data-tab={tab}>
      <div className="tab-title">
        <h1>{title ?? tabCopy[tab].title}</h1>
        <p>
          {/* There from the start, or a screen reader would not say what comes into it. */}
          {doing === undefined ? null : (
            <span className="tab-doing" role="status" data-testid="tab-doing">
              {doing ? (
                <>
                  {still ? null : <i className="progress-dot" aria-hidden="true" />}
                  {doing}
                </>
              ) : null}
            </span>
          )}
          {doing ? null : (sub ?? tabCopy[tab].sub)}
        </p>
      </div>
      {actions ? <TopActions {...actions} /> : end}
    </header>
  )
}

/**
 * otto/mamoru#517 (6, mock v26): the one loading look of every tab (Portfolio, Positions, History, Stats): the same
 * skeleton under the tab's header, the same shimmer and timing; the content then fades in the same way on each.
 */
export function TabSkeleton() {
  return (
    <div className="tab-skel" aria-busy="true" aria-label="Loading" data-testid="tab-skeleton">
      <i />
      <i />
      <i />
      <i className="big" />
    </div>
  )
}

/** Portfolio's one engine line: the pulsing dot, what Mamoru is doing, and the way to Positions. */
export function EngineLine({ line, tier = 'acting', hush = false }: { /** otto/mamoru#682: what is being done is said under the title; this says nothing meanwhile, and keeps its room. */ hush?: boolean; line: ReactNode; /** otto/mamoru#549: the dot pulses only while Mamoru acts. */ tier?: 'acting' | 'waiting' | 'working' }) {
  return (
    <div className={`pf-pulse is-${tier}${hush ? ' hush' : ''}`} data-testid="engine-line" data-tier={tier} role="status">
      <span className="pf-pulse-line">
        <span className="pf-pulse-dot" aria-hidden="true" />
        <span>{line}</span>
      </span>
      <Link to={TAB_PATH.positions} className="pf-pulse-go">
        {tabCopy.positions.label} →
      </Link>
    </div>
  )
}

type SeenStore = Pick<Storage, 'getItem' | 'setItem'>
const seenKey = (accountKey: string) => `mamoru:history-seen:${accountKey}`
function local(): SeenStore | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** When this viewer last opened History for this account (the newest row it showed then); null when never, or no storage. */
export function readHistorySeen(accountKey: string, store: () => SeenStore | null = local): string | null {
  try {
    return store()?.getItem(seenKey(accountKey)) ?? null
  } catch {
    return null
  }
}

export function writeHistorySeen(accountKey: string, at: string, store: () => SeenStore | null = local): void {
  try {
    store()?.setItem(seenKey(accountKey), at)
  } catch {
    // Private window or blocked storage: the dot then lasts this page only.
  }
}

/** HISTORY's dot: a row newer than the last visit. Never visited (no record): no dot; the first read is the baseline. */
export function historyDot(latestAt: string | null, seenAt: string | null): boolean {
  if (!latestAt || !seenAt) return false
  const a = Date.parse(latestAt)
  const b = Date.parse(seenAt)
  return Number.isFinite(a) && Number.isFinite(b) && a > b
}
