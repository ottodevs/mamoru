import { randomBytes } from 'node:crypto'
import type { AccountContext, ApprovalAnswer } from '@mamoru/domain'
import type { Moves } from './bridge-out.ts'
import { HttpError, type Operator } from './operator.ts'

// otto/mamoru#680: an app that lost the answer to an approval asks what came of it, by its id. The question also closes it: what was
// prepared and not taken by then is dropped, so "never" stays true whenever its submit arrives.

/**
 * The id of an approval that can be asked about: when it was prepared, in ms (12 hex digits), and 16 random bytes. What is sent with
 * it is written down under this id before it is sent.
 */
export const approvalId = (now = Date.now()): string => now.toString(16).padStart(12, '0') + randomBytes(16).toString('hex')

/** When the approval `id` was prepared; null for what is not one of these ids. */
export const preparedAt = (id: string): number | null => (/^[0-9a-f]{44}$/.test(id) ? Number.parseInt(id.slice(0, 12), 16) : null)
/** An id of an earlier version, or of what is not asked about (a backup signer, a recovery file, the update of a Safe): 16 bytes alone. */
const unasked = (id: string): boolean => /^[0-9a-f]{32}$/.test(id)

/** The approvals whose submit is being worked on, from before it looks for what was prepared until it answers. */
export class InHand {
  private readonly all = new Map<string, number>()
  private readonly key = (accountKey: string, id: unknown): string => `${accountKey} ${String(id)}`

  has(accountKey: string, id: string): boolean {
    return this.all.has(this.key(accountKey, id))
  }

  /** `run`, with its approval in hand meanwhile. */
  async during<T>(accountKey: string, id: unknown, run: () => Promise<T>): Promise<T> {
    const key = this.key(accountKey, id)
    this.all.set(key, (this.all.get(key) ?? 0) + 1)
    try {
      return await run()
    } finally {
      const left = this.all.get(key)! - 1
      if (left) this.all.set(key, left)
      else this.all.delete(key)
    }
  }
}

/**
 * What came of an approval of this account. Nothing is waited for in here: a submit that arrives with the question came before all of
 * it, and has its mark, or comes after, and finds nothing prepared. An id of another account, a malformed one and one that never was
 * are all "never". One that is not asked about is left as it is.
 */
export function approvalAsked(ctx: AccountContext, prepareId: unknown, op: Operator, moves: Moves | null, hands: InHand): ApprovalAnswer {
  const id = typeof prepareId === 'string' ? prepareId : ''
  const sent = op.approvalSent(ctx, id) ?? moves?.approvalSent(ctx.accountKey, id)
  if (sent) return sent
  if (hands.has(ctx.accountKey, id)) return { state: 'in-hand' }
  const notKept = () => new HttpError(409, 'APPROVAL_NOT_KEPT', 'what came of that approval is not known here')
  if (unasked(id)) throw notKept()
  op.dropApproval(ctx.accountKey, id)
  moves?.dropApproval(ctx.accountKey, id)
  if (moves?.mayHaveSent(ctx.accountKey, id)) throw notKept()
  return { state: 'never' }
}
