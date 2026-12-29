// otto/mamoru#497: the recovery screens' real client (lib/recovery-flow.ts RecoveryClient), its own chunk: the passkey, the
// file's key and the Worker's /api/recovery routes, none of it before somebody asks to recover an account.
import type { Address } from '@mamoru/domain'
import { RecoveryRequestError, type NewPasskey } from './guardian-recovery.ts'
import { base64url, createOwnerPasskey, labelPasskey, PasskeyError } from './passkey.ts'
import { isPasskeyCancel } from './passkey-sign.ts'
import { withDecryptedKey } from './recovery-file.ts'
import type { RecoveryClient } from './recovery-flow.ts'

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
    // Another try helps with a prompt that gave nothing, not with a browser that cannot make this kind of passkey.
    if (e instanceof PasskeyError && /browser|authenticator/i.test(e.message)) throw new RecoveryRequestError('PASSKEY_UNSUPPORTED', e.message)
    throw new RecoveryRequestError('PASSKEY_FAILED', 'The new passkey could not be made. Try again.')
  }
}

// TODO(#613 C2, C3): `ahead`, `start`, `one` and `progress` come with the routes of the recovery on every Safe. Until then nothing
// here signs or sends, and the Worker does not offer the screens (AppConfig.recovery).
const pending = () => Promise.reject(new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'Mamoru did not answer.'))
export const recoveryClient: RecoveryClient = {
  createPasskey,
  check: ({ file, password }) => withDecryptedKey(file, password, () => undefined),
  start: pending,
  one: pending,
  progress: pending,
}
