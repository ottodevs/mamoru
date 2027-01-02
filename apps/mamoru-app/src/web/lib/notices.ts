// otto/mamoru#616: one notice above the page at a time (the band under the nav). This is the order, in one place.
import type { AccountSecurity } from '@mamoru/account/security'

/** What holds the band. `signature`: the engine waits for the owner; `backup`: only the passkey backup is left to tick. */
export type HomeNotice = 'recovery' | 'signature' | 'security' | 'strategies' | 'backup'

/** Who holds the account is the question: others do already, or a recovery waits. Nothing is signed before that is read. */
export const ownersFirst = (sec: AccountSecurity | undefined): boolean => !!sec?.known && (sec.reason === 'held-by-others' || sec.reason === 'unknown-module' || !!sec.recoveryWaiting)

/**
 * A recovery someone started comes first: it has a date and the owner can still cancel it. So does an account that ended with
 * owners Mamoru does not know: nobody is asked to sign on it before they read that. Then a signature, without which the engine
 * does nothing. Then the account's security, and only once that is settled the choice of a strategy.
 *
 * Security is settled at level 2 (a second signer and a recovery method), or with a second signer where the recovery cannot
 * be set up yet: a notice nobody can act on would keep the strategy out for good. A guardian nobody knows can always be removed. Never while the owners were not read.
 *
 * otto/mamoru#634: `null` is "not read yet". What comes after it in this order waits, or it would show for a moment and leave. A guardian nobody
 * knows does not: that is said at once.
 *
 * otto/mamoru#680: nor does it wait for `line`, which Home says below of an approval: it is looked for (lib/lost-answer.ts), or it did not go through
 * and can be approved again (#682). The rest of the security, the strategy and the backup do: never two notices at once.
 */
export function homeNotice(o: { sec: AccountSecurity | undefined; recovery: boolean; signature: boolean | null; strategies: boolean | null; /** The account can add a recovery method now. */ recoveryOffered: boolean; line: boolean | null }): HomeNotice | null {
  if (o.recovery) return 'recovery'
  const { sec } = o
  if (ownersFirst(sec)) return 'security'
  if (o.signature) return 'signature'
  if (!sec?.known) return null
  if (sec.reason === 'unknown-guardian') return 'security'
  if (o.line !== false || o.signature === null) return null
  if (sec.level === 0 || (sec.level === 1 && (!sec.secondSigner || o.recoveryOffered))) return 'security'
  if (o.strategies === null) return null
  if (o.strategies) return 'strategies'
  return sec.passkeyBackup ? null : 'backup'
}
