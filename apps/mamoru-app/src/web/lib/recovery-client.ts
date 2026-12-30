// otto/mamoru#497: the recovery screens' real client (lib/recovery-flow.ts RecoveryClient), its own chunk: the passkey, the
// file's key and the Worker's /api/recovery routes, none of it before somebody asks to recover an account.
import { SUPPORTED_CHAINS, type Address } from '@mamoru/domain'
import { askChallenge, post, RecoveryRequestError, startRecoveryWithFile, type NewPasskey, type RecoveryChallenge } from './guardian-recovery.ts'
import { base64url, createOwnerPasskey, labelPasskey, PasskeyError } from './passkey.ts'
import { isPasskeyCancel } from './passkey-sign.ts'
import { withDecryptedKey } from './recovery-file.ts'
import type { RecoveryClient, RecoveryProgress, RecoveryStart } from './recovery-flow.ts'

const chainName = (chainId: number) => SUPPORTED_CHAINS.find((c) => c.chainId === chainId)?.name ?? `chain ${chainId}`

/**
 * The passkey that takes over. The challenge is the browser's own: nothing here proves the passkey to Mamoru, the request
 * does that when it signs the Worker's nonce. Named as the account it will open.
 */
async function createPasskey(account: Address): Promise<NewPasskey> {
  try {
    const c = await createOwnerPasskey({ challenge: base64url(crypto.getRandomValues(new Uint8Array(32))), token: 'recovery', rpId: location.hostname, expiresAt: new Date(Date.now() + 300_000).toISOString() })
    try {
      labelPasskey(c.userId, account, location.hostname === 'beta.mamoru.lol')
    } catch {
      // Only its name in the password manager: the passkey is saved.
    }
    return { credentialId: c.passkey.credentialId, x: c.passkey.x, y: c.passkey.y }
  } catch (e) {
    if (isPasskeyCancel(e)) throw new RecoveryRequestError('PASSKEY_CANCELLED', 'No passkey was made.')
    if (e instanceof PasskeyError && e.unsupported) throw new RecoveryRequestError('PASSKEY_UNSUPPORTED', e.message)
    throw new RecoveryRequestError('PASSKEY_FAILED', 'The new passkey could not be made. Try again.')
  }
}

/** Of the ten minutes the text of a challenge is good, how long one asked for early is still used: the prompt and the file come after. */
const EARLY_MS = 5 * 60_000
const early = new Map<Address, { at: number; challenge: Promise<RecoveryChallenge> }>()
const fresh = (e: { at: number } | undefined) => !!e && Date.now() - e.at < EARLY_MS
function ahead(account: Address): void {
  if (fresh(early.get(account))) return
  const asked = { at: Date.now(), challenge: askChallenge(account) }
  early.set(account, asked)
  // The start asks again, and says what is wrong.
  asked.challenge.catch(() => void (early.get(account) === asked && early.delete(account)))
}
/** Single use, as the server takes it. */
async function challengeOf(account: Address): Promise<RecoveryChallenge | undefined> {
  const e = early.get(account)
  early.delete(account)
  return fresh(e) ? e!.challenge.catch(() => undefined) : undefined
}

// The attempt a new passkey was last sent with, public data as the passkey kept beside it (recovery-flow.ts): when its answer
// was lost, the second start finds it by this and is that same one.
const SENT = 'mamoru.recovery.sent:'
const sent = new Map<string, string>()
function keepSent(p: NewPasskey, attempt: string): void {
  sent.set(p.credentialId, attempt)
  try {
    sessionStorage.setItem(SENT + p.credentialId, attempt)
  } catch {
    // No storage: this page still has it.
  }
}
function sentWith(p: NewPasskey): string | null {
  try {
    return sent.get(p.credentialId) ?? sessionStorage.getItem(SENT + p.credentialId)
  } catch {
    return null
  }
}

async function progress(account: Address, attempt: string): Promise<RecoveryProgress | null> {
  try {
    const p = (await post('/api/recovery/progress', { account, attempt })) as RecoveryProgress
    if (typeof p.state !== 'string' || !Array.isArray(p.targets)) throw new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'Mamoru did not answer.')
    return p
  } catch (e) {
    if (e instanceof RecoveryRequestError && e.code === 'RECOVERY_NOT_FOUND') return null
    throw e
  }
}

/** An account with one Safe, on Base: no Safe is ever left out, so `leaveOut` is not asked. */
async function start({ account, file, password, newPasskey }: Parameters<RecoveryClient['start']>[0]): Promise<RecoveryStart> {
  const before = sentWith(newPasskey)
  if (before) {
    // Not known is not "nothing was sent": nothing is asked for again until Mamoru says how that one stands.
    const p = await progress(account, before).catch(() => {
      throw new RecoveryRequestError('RECOVERY_UNKNOWN', 'The recovery may have started.')
    })
    if (p && p.state !== 'ended' && p.state !== 'dropped') return { attempt: before, progress: p }
  }
  const challenge = await challengeOf(account)
  const s = await startRecoveryWithFile({ account, file, password, newPasskey, ...(challenge ? { challenge } : {}), sending: (attempt) => keepSent(newPasskey, attempt) })
  return {
    attempt: s.attempt,
    progress: {
      state: 'waiting',
      startedAt: new Date().toISOString(),
      readyAt: s.executeAfter,
      targets: [{ chainId: s.chainId, network: chainName(s.chainId), safe: s.safe, state: 'waiting', executeAfter: s.executeAfter, waitSeconds: s.waitSeconds }],
      leftOut: [],
    },
  }
}

// TODO(#613 C2, C3): `one`, and `start` for an account with more than one Safe, come with the recovery on every Safe. The server
// refuses those accounts.
export const recoveryClient: RecoveryClient = {
  createPasskey,
  check: ({ file, password }) => withDecryptedKey(file, password, () => undefined),
  ahead,
  start,
  one: () => Promise.reject(new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'Mamoru did not answer.')),
  progress,
}
