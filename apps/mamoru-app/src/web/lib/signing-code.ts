// otto/mamoru#632: the code behind the account's signing screens (the Security panel, a recovery request's cancel, the
// signers list) is a chunk of its own. A button must never be drawn off only because that code has not arrived, and a
// passkey prompt has to start from the owner's tap (WebKit), so no await may sit between the tap and the prompt: the
// code is asked for as soon as the app is idle with a signed-in account, and a screen that needs it starts from what
// is already here (`loaded`) instead of from nothing.

type AccountSecurityLib = typeof import('./account-security.ts')
type GuardianLib = typeof import('./guardian.ts')
type SignersLib = typeof import('./signers.ts')

let account: AccountSecurityLib | undefined
let guardian: GuardianLib | undefined
let signers: SignersLib | undefined

/**
 * What a screen says when its code did not arrive (nothing stays off in silence). A browser keeps a failed module for the page's
 * life, so asking again does not help: the way out is a reload.
 */
export const signingCodeFailed = 'Could not load this step. Check your connection and reload the page.'
const asked = <T>(load: () => Promise<T>, keep: (m: T) => T): Promise<T> =>
  load().then(keep, () => {
    throw new Error(signingCodeFailed)
  })

// Every screen loads through these, so `loaded()` is filled whichever asked first.
export const loadAccountSecurityLib = (): Promise<AccountSecurityLib> => asked(() => import('./account-security.ts'), (m) => (account = m))
export const loadGuardianLib = (): Promise<GuardianLib> => asked(() => import('./guardian.ts'), (m) => (guardian = m))
export const loadSignersLib = (): Promise<SignersLib> => asked(() => import('./signers.ts'), (m) => (signers = m))

/** What has arrived so far, for a first render that already has it. */
export const loaded = (): { account: AccountSecurityLib | undefined; guardian: GuardianLib | undefined; signers: SignersLib | undefined } => ({ account, guardian, signers })

/** Asks for all of it; never throws (a failed chunk is asked for again by the screen that needs it). */
export const preloadSigningCode = (): Promise<unknown> => Promise.allSettled([loadAccountSecurityLib(), loadGuardianLib(), loadSignersLib()])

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
