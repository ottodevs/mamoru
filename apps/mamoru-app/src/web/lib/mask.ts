// otto/mamoru#486 (point 12): tap Total value to mask every money figure on the page; tap again to show them. Per
// viewer: kept in this browser only (a missing or blocked storage just starts visible). Visible by default.
import { useSyncExternalStore } from 'react'

const KEY = 'mamoru.amounts-hidden'
/** The mock's glyphs (v32): each digit becomes one of these by its position, so the figure keeps its shape. */
const GLYPHS = '*"$%)?!#'

function read(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(KEY) === '1'
  } catch {
    return false
  }
}

let hidden = read()
const subs = new Set<() => void>()

export function amountsHidden(): boolean {
  return hidden
}

export function setAmountsHidden(next: boolean): void {
  hidden = next
  try {
    if (next) localStorage.setItem(KEY, '1')
    else localStorage.removeItem(KEY)
  } catch {
    /* storage blocked: the choice lasts for this page only */
  }
  for (const f of subs) f()
}

const subscribe = (f: () => void) => {
  subs.add(f)
  return () => {
    subs.delete(f)
  }
}

/** Digits become glyphs; signs, separators, the decimal point and units stay. */
export function maskDigits(s: string): string {
  let out = ''
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!
    out += ch >= '0' && ch <= '9' ? GLYPHS[(i * 5 + 3) % GLYPHS.length] : ch
  }
  return out
}

/** Whether money figures are masked now; re-renders when the owner taps the total. (The SPA has no server render.) */
export function useAmountsHidden(): boolean {
  return useSyncExternalStore(subscribe, amountsHidden, amountsHidden)
}

/** A money string as the page should show it now: `mask('1,000.00')`. */
export function useMask(): (s: string) => string {
  const h = useAmountsHidden()
  return h ? maskDigits : (s) => s
}

/**
 * Inside a sentence, only the amounts: a number with a decimal part ("41.20 USDC", "0.0115 WETH", "1,000.00").
 * Step counts, times, dates and percentages ("21.4%") stay readable.
 */
export function maskAmounts(text: string): string {
  return text.replace(/\d[\d,]*\.\d+(?![\d%])/g, maskDigits)
}

/** A sentence as the page should show it now: its amounts masked while the owner has hidden them. */
export function useMaskText(): (s: string) => string {
  const h = useAmountsHidden()
  return h ? maskAmounts : (s) => s
}
