// otto/mamoru#613 (spec 018 RC-33): the operator tells the app Worker the state of a finished recovery, the only source the
// Worker takes it from. The Worker of the settings pull (MAMORU_SETTINGS_URL), signed with the same shared secret over the
// path, the exact body and the time. Resolved only when the Worker answers that this very state is applied: any other
// answer, a page of an older version included, throws, and the operator tells it again on its next pass.
import { opsRequestSignature } from '@mamoru/operator-auth'
import { RECOVERY_STATE_PATH, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'

export type RecoveryTellerDeps = { url: string; secret: string; fetch?: (input: string, init: RequestInit) => Promise<Response>; now?: () => number }

export const recoveryTeller = (o: RecoveryTellerDeps) => async (m: RecoveryStateMessage): Promise<void> => {
  const to = new URL(RECOVERY_STATE_PATH, o.url)
  const body = JSON.stringify(m)
  const ts = Math.floor((o.now ?? Date.now)() / 1000)
  const res = await (o.fetch ?? fetch)(to.toString(), {
    method: 'POST',
    // The Worker refuses any POST that does not come from its own origin (middleware/origin.ts).
    headers: { 'content-type': 'application/json', origin: to.origin, 'x-mamoru-sig': await opsRequestSignature(o.secret, RECOVERY_STATE_PATH, body, ts), 'x-mamoru-ts': String(ts) },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  })
  const answer = (await res.json().catch(() => null)) as { state?: unknown; code?: unknown } | null
  if (!res.ok || answer?.state !== m.state) throw new Error(`the Worker answered ${res.status}${typeof answer?.code === 'string' ? ` ${answer.code.slice(0, 40)}` : ''}`)
}
