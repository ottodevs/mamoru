import type { Context } from 'hono'
import type { Db } from '../env.ts'
import { advanceSignCount, type AccountRow } from '../accounts/store.ts'
import { DECOY_KEY, checkClaims, decodeB64url, signCountOf, verifyP256, type Assertion, type Expected } from './webauthn.ts'

// The owner check every passkey sign-in runs (otto/mamoru#6), shared by the normal sign-in and the support link
// (otto/mamoru#488) so both accept exactly the same assertions.

export const MAX_BODY_BYTES = 8 * 1024
export const CREDENTIAL_ID = /^[A-Za-z0-9_-]{16,1023}$/

/** The JSON object of a sign-in request, or null when it is too big or not an object. */
export async function readBody(c: Context): Promise<Record<string, unknown> | null> {
  if (Number(c.req.header('content-length') ?? '0') > MAX_BODY_BYTES) return null
  const text = await c.req.text()
  if (text.length > MAX_BODY_BYTES) return null
  try {
    const parsed: unknown = JSON.parse(text)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

export type AssertionBody = Assertion & { credentialId: string }

/** The assertion fields of a sign-in body (base64url, as navigator.credentials.get returns them); null when malformed. */
export function assertionOf(body: Record<string, unknown>): AssertionBody | null {
  const credentialId = body.credentialId
  const authenticatorData = decodeB64url(body.authenticatorData, 2048)
  const clientDataJSON = decodeB64url(body.clientDataJSON, 4096)
  const signature = decodeB64url(body.signature, 256)
  if (typeof credentialId !== 'string' || !CREDENTIAL_ID.test(credentialId) || !authenticatorData || !clientDataJSON || !signature) return null
  return { credentialId, authenticatorData, clientDataJSON, signature }
}

/** The key that must have signed, its signature counter, and where that counter is kept. */
export type SigningKey = { x: string; y: string; count: number; advance: (count: number) => Promise<boolean> }

/** The passkey the account was created with. */
const creationKey = (db: Db, row: AccountRow): SigningKey => ({ x: row.passkey_x, y: row.passkey_y, count: row.passkey_sign_count ?? 0, advance: (n) => advanceSignCount(db, row.account_key, n) })

/**
 * Verifies `a` as the owner of `row` (null when no account matches). Every call does the same work whatever is wrong:
 * the claims are evaluated and one P-256 verification runs (against the decoy key when there is no row), so a caller
 * cannot tell an unknown credential from a wrong key or a refused flag by what the request cost.
 * Returns the account only when every check passed; `why` names the first refusal, for the log.
 */
export async function verifyOwner(
  db: Db,
  a: AssertionBody,
  expected: Expected,
  row: AccountRow | null,
  /** otto/mamoru#497, #613: the key that signs for the account when it is not the one it was created with. */
  by: SigningKey | null = row && creationKey(db, row),
): Promise<{ account: AccountRow | null; why: string | null }> {
  const claims = await checkClaims(a, expected)
  const key = row && by
  const verified = await verifyP256(key ?? DECOY_KEY, claims.signed, a.signature)
  const account: AccountRow | null = key && verified ? row : null
  let why: string | null = claims.reason ?? (account ? null : row ? 'signature' : 'credential')
  if (!why && account && key) {
    // Signature counter (WebAuthn 7.2 step 22). Synced passkeys always report 0 and are accepted. Once a counter was
    // seen, it must increase: one that does not is a second copy of the authenticator, and that assertion is refused.
    const seen = signCountOf(a.authenticatorData)
    const stored = key.count
    if ((seen !== 0 || stored !== 0) && !(seen > stored && (await key.advance(seen)))) {
      console.warn(`signin: signature counter did not increase for account ${account.account_key} (stored ${stored}, got ${seen})`)
      why = 'sign count'
    }
  }
  return why ? { account: null, why } : { account, why: null }
}
