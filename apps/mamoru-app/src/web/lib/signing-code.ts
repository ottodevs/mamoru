// otto/mamoru#632: the code behind the account's signing screens (the Security panel, a recovery request's cancel, the
// signers list) is a chunk of its own. A button must never be drawn off only because that code has not arrived, and a
// passkey prompt has to start from the owner's tap (WebKit), so no await may sit between the tap and the prompt: the
// code is asked for as soon as the app is idle with a signed-in account, and a screen that needs it starts from what
// is already here (`loaded`) instead of from nothing.

type AccountSecurityLib = typeof import('./account-security.ts')
type GuardianLib = typeof import('./guardian.ts')
type GuardianSafesLib = typeof import('./guardian-safes.ts')
type SignersLib = typeof import('./signers.ts')

let account: AccountSecurityLib | undefined
let guardian: GuardianLib | undefined
let safes: GuardianSafesLib | undefined
let signers: SignersLib | undefined

/**
 * What a screen says when its code did not arrive (nothing stays off in silence). A browser may keep a failed module for the
 * page's life, so the way out it offers is a reload, which works in all of them.
 */
export const signingCodeFailed = 'Could not load this step. Check your connection and reload the page.'
const asked = <T>(load: () => Promise<T>, keep: (m: T) => T): Promise<T> =>
  load().then(keep, (cause: unknown) => {
    throw new Error(signingCodeFailed, { cause })
  })

// Every screen loads through these, so `loaded()` is filled whichever asked first.
export const loadAccountSecurityLib = (): Promise<AccountSecurityLib> => asked(() => import('./account-security.ts'), (m) => (account = m))
export const loadGuardianLib = (): Promise<GuardianLib> => asked(() => import('./guardian.ts'), (m) => (guardian = m))
/** The same for the account's Safes besides its home: asked for only by what shows one of them. */
export const loadGuardianSafesLib = (): Promise<GuardianSafesLib> => asked(() => import('./guardian-safes.ts'), (m) => (safes = m))
export const loadSignersLib = (): Promise<SignersLib> => asked(() => import('./signers.ts'), (m) => (signers = m))

/** How long a screen waits for its code before it offers the reload. The code may still land after it. */
export const SLOW_CODE_MS = 15_000
/** The same load, for a tap that waits for it busy: past the limit it fails, so the screen is never held by a request that hangs. */
export function inTime<T>(load: Promise<T>, ms: number = SLOW_CODE_MS): Promise<T> {
  let t: ReturnType<typeof setTimeout>
  return Promise.race([load, new Promise<never>((_, no) => (t = setTimeout(() => no(new Error(signingCodeFailed)), ms)))]).finally(() => clearTimeout(t))
}

/** What has arrived so far, for a first render that already has it. */
export const loaded = (): { account: AccountSecurityLib | undefined; guardian: GuardianLib | undefined; safes: GuardianSafesLib | undefined; signers: SignersLib | undefined } => ({ account, guardian, safes, signers })

/**
 * Asks for what the account's screens run; never throws (the screen that needs a failed one asks again). `panel`: the account has
 * the Security panel and the signers list; without them only the recovery band is left, which runs the account-security code.
 */
export const preloadSigningCode = (panel: boolean): Promise<unknown> => Promise.allSettled(panel ? [loadAccountSecurityLib(), loadGuardianLib(), loadSignersLib()] : [loadAccountSecurityLib()])

/** The signers list's code as that screen composes it, when both modules are here already. */
export const loadedSignersLib = (): (SignersLib & Pick<AccountSecurityLib, 'nextFollow' | 'approveFollow'>) | null =>
  signers && account ? { ...signers, nextFollow: account.nextFollow, approveFollow: account.approveFollow } : null

/**
 * Whether the idle preload runs: signed in (never the visitor's example, never signed out), the account has a screen that needs
 * the code, the connection is not a saver's or 2g, and the first reads have settled (none in flight).
 */
export function shouldPreload(o: { accountKey: string | undefined; needed: boolean; saveData?: boolean; effectiveType?: string; fetching: number }): boolean {
  if (!o.accountKey || !o.needed || o.fetching > 0 || o.saveData) return false
  return o.effectiveType !== 'slow-2g' && o.effectiveType !== '2g'
}

export const connectionNow = (): { saveData: boolean; effectiveType: string | undefined } => {
  const c = (globalThis as { navigator?: { connection?: { saveData?: boolean; effectiveType?: string } } }).navigator?.connection
  return { saveData: c?.saveData === true, effectiveType: c?.effectiveType }
}
