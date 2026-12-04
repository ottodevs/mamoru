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
  /** Binds this device to an existing user: a fresh session cookie on the response. The caller has proven who it is. */
  bind(c: Context, userId: string): Promise<ProductSession>
  /** After the route answered: puts any pending session renewal on the final response. */
  commit(c: Context): Promise<void>
}
