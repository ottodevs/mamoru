import type { AppSettings, Env } from './env.ts'
import type { ProductAuthPort } from './auth/port.ts'

export type AppEnv = {
  Bindings: Env
  // accountKey: set by a route once it resolves the session to an account; read by the activity-tracking middleware.
  Variables: {
    settings: AppSettings
    auth: ProductAuthPort
    now: () => Date
    accountKey?: string
    /** otto/mamoru#485: the request comes from a read-only /ops view; its reads are not the owner's activity. */
    opsView?: true
    /** otto/mamoru#67: the fetch the operator routes use, also used to ask a chain's operator for /health. */
    operatorFetch: (input: string, init: RequestInit) => Promise<Response>
  }
}
