// Spec 015 (otto/mamoru#560): `/?withdraw=<amount>` from the account MCP's withdraw link opens the existing withdraw
// dialog with that amount filled in. Nothing is signed or sent: the owner reviews and signs with their passkey, as from
// the Withdraw button. The router keeps only the search params it knows, so the intent is read here before it starts,
// kept for this tab (sessionStorage) across a sign-in, taken once by Home, and dropped from the address bar.

const KEY = 'mamoru:withdraw-intent'
/** An intent older than this is dropped: a link opened long ago never pops a dialog later. */
export const INTENT_TTL_MS = 15 * 60 * 1000
const AMOUNT = /^\d{1,9}(\.\d{1,2})?$/

type Stored = { amount: string; at: number }

/** The amount of a withdraw link, canonical (no leading zeros), or null when absent or not a positive amount. */
export function parseIntent(search: string): string | null {
  const raw = new URLSearchParams(search).get('withdraw')
  if (raw === null) return null
  const s = raw.trim()
  if (s === '') return ''
  if (!AMOUNT.test(s) || !(Number(s) > 0)) return null
  return s.replace(/^0+(?=\d)/, '')
}

/** Reads `?withdraw=` once at boot, keeps it for this tab and removes it from the URL. */
export function captureWithdrawIntent(loc: Pick<Location, 'search' | 'pathname' | 'hash'> = location, store: Pick<Storage, 'setItem'> | null = safeStore(), now = Date.now()): void {
  if (!new URLSearchParams(loc.search).has('withdraw')) return
  const amount = parseIntent(loc.search)
  try {
    if (amount !== null) store?.setItem(KEY, JSON.stringify({ amount, at: now } satisfies Stored))
  } catch {
    // Storage blocked (private mode): the link simply opens Home.
  }
  const rest = new URLSearchParams(loc.search)
  rest.delete('withdraw')
  const q = rest.toString()
  history.replaceState(history.state, '', `${loc.pathname}${q ? `?${q}` : ''}${loc.hash}`)
}

/** The pending amount ('' = open with no amount), taken once; null when there is none or it is too old. */
export function takeWithdrawIntent(store: Pick<Storage, 'getItem' | 'removeItem'> | null = safeStore(), now = Date.now()): string | null {
  try {
    const raw = store?.getItem(KEY)
    if (!raw) return null
    store?.removeItem(KEY)
    const v = JSON.parse(raw) as Partial<Stored>
    if (typeof v.amount !== 'string' || typeof v.at !== 'number' || now - v.at > INTENT_TTL_MS || now < v.at) return null
    return v.amount === '' || AMOUNT.test(v.amount) ? v.amount : null
  } catch {
    return null
  }
}

function safeStore(): Storage | null {
  try {
    return typeof sessionStorage === 'undefined' ? null : sessionStorage
  } catch {
    return null
  }
}
