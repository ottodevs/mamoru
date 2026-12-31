// otto/mamoru#634: what stood above a tab the last time this browser showed it. A notice and Withdraw depend on reads that take
// seconds; their room is kept from the first frame, so nothing under them moves when they arrive. Sizes only: what a notice
// says, and whether there is one, always comes from this visit's own reads.
import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react'

export type HeadActions = 'none' | 'add' | 'both'
export interface LastLook {
  /** The height of everything in the band's place, margins included, and the page's width it was measured at. */
  room: number
  width: number
  head: HeadActions
}

type Store = Pick<Storage, 'getItem' | 'setItem'>
const key = (accountKey: string, tab: string) => `mamoru:last-look:${accountKey}:${tab}`
/** No notice is taller than this; a number from storage that is, is not one of ours. */
const MAX_ROOM = 1200

function local(): Store | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

export function readLook(accountKey: string, tab: string, store: () => Store | null = local): LastLook | null {
  try {
    const v = JSON.parse(store()?.getItem(key(accountKey, tab)) ?? 'null') as Partial<LastLook> | null
    if (!v || typeof v.room !== 'number' || typeof v.width !== 'number' || !(v.room >= 0 && v.room <= MAX_ROOM)) return null
    return v.head === 'none' || v.head === 'add' || v.head === 'both' ? { room: v.room, width: v.width, head: v.head } : null
  } catch {
    return null
  }
}

export function writeLook(accountKey: string, tab: string, look: LastLook, store: () => Store | null = local): void {
  try {
    store()?.setItem(key(accountKey, tab), JSON.stringify(look))
  } catch {
    // Private window or blocked storage: the next visit moves once, as a first one does.
  }
}

/** The height of what the band's place holds, its margins included. A dialog opened from there takes none. */
export function roomOf(wrap: Element): number {
  let sum = 0
  for (const el of wrap.children) {
    if (!(el instanceof HTMLElement) || el.offsetParent === null) continue
    const css = getComputedStyle(el)
    sum += el.getBoundingClientRect().height + (parseFloat(css.marginTop) || 0) + (parseFloat(css.marginBottom) || 0)
  }
  return Math.round(sum * 100) / 100
}

/** With the scrollbar: a page that is still short has none, and is as wide. */
const pageWidth = () => (typeof window === 'undefined' ? 0 : window.innerWidth)

/**
 * While the first reads of the page are on their way (`settled` false): how the tab looked last time. `room` is 0 at another
 * width, where a notice has another height. Once they are in, the look of the tab is written down for the next visit, and
 * again whenever what the band holds comes, goes or changes size. `live` false (a read failed): nothing is written, so a bad
 * moment does not replace a good look.
 */
export function useLastLook(o: { accountKey: string; tab: string; settled: boolean; live: boolean; head: HeadActions; wrap: RefObject<HTMLElement | null> }): { room: number; head: HeadActions | null } {
  const { accountKey, tab, settled, live, head, wrap } = o
  const last = useMemo(() => readLook(accountKey, tab), [accountKey, tab])
  // A later wait for the same account (another read of the page) finds the page as it is: the room was for its first one.
  const done = useRef<string | null>(null)
  // Before the paint: a new tab never has its band written down under the name of the one before.
  useLayoutEffect(() => {
    const el = wrap.current
    if (settled) done.current = accountKey
    if (!settled || !live || !el) return
    let was = ''
    const write = () => {
      // Stats and the example hide the band: that says nothing about it.
      if (el.closest('[hidden]')) return
      const look = { room: roomOf(el), width: pageWidth(), head }
      const now = `${look.room} ${look.width}`
      if (now === was) return
      was = now
      writeLook(accountKey, tab, look)
    }
    const sizes = new ResizeObserver(write)
    const watch = () => {
      sizes.disconnect()
      for (const c of el.children) sizes.observe(c, { box: 'border-box' })
      write()
    }
    const first = requestAnimationFrame(watch)
    const list = new MutationObserver(watch)
    list.observe(el, { childList: true })
    return () => {
      cancelAnimationFrame(first)
      list.disconnect()
      sizes.disconnect()
    }
  }, [accountKey, tab, settled, live, head, wrap])
  if (settled || done.current === accountKey || !last) return { room: 0, head: null }
  return { room: last.width === pageWidth() ? last.room : 0, head: last.head }
}
