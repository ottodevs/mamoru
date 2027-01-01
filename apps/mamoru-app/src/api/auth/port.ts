import type { Context } from 'hono'

/**
 * Product login (plan, ProductAuthPort). A login identifies a person; it never
 * signs, never owns the account and has no authority over funds (FR-ONB-001).
 */
/** readOnly: an /ops view of the owner's account (otto/mamoru#485), never a session of the owner. */
export type ProductSession = { userId: string; email?: string; readOnly?: true }

export interface ProductAuthPort {
  /** The session carried by the request, or null. */
  current(c: Context): Promise<ProductSession | null>
  /** The current session, or a new one bound to the response. */
  ensure(c: Context): Promise<ProductSession>
  /**
   * Binds this device to an existing user: a fresh session cookie on the response. The caller has proven who it is.
   * `epoch`: the user's session epoch as read before that proof (otto/mamoru#613); one raised since ends this session too.
   */
  bind(c: Context, userId: string, epoch: number): Promise<ProductSession>
  /**
   * otto/mamoru#613 (spec 018 RC-09): this device stays signed in after the removal it just approved ended the user's
   * sessions: its cookie is reissued at `epoch` with the response.
   */
  keep(userId: string, epoch: number): void
  /** After the route answered: puts any pending session renewal on the final response. */
  commit(c: Context): Promise<void>
}
