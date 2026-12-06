import { BASE_CHAIN_ID, ReasonError, type AccountContext, type Address, type Hex0x, type RemoteSpec } from '@mamoru/domain'
import { registryFor, type Registry } from '@mamoru/registry'
import { assertRemoteSafe, isV4RemoteSpec, remoteAccountKey, remoteInput, v4RemoteFromSpec } from '@mamoru/account/remote'
import type { Db } from './env.ts'
import { BASE } from './sleeves.ts'
import type { AccountRow } from './accounts/store.ts'

/**
 * otto/mamoru#251: the account's own Safe on a remote bucket's chain. The Base operator offers it (an owner tx's
 * `remote`, a funding view's `remote`); the Worker never takes the address on trust: it rebuilds it from the keys in its
 * own D1 row of the Base account, so the bridge-out recipient the owner is asked to sign is the Safe those keys give.
 */

export type RemoteOffer = { chainId: number; address: Hex0x; spec: RemoteSpec }

/** The chains a remote Safe may live on. */
export const REMOTE_CHAINS: readonly number[] = [143]

/** The registry the remote Safe of a chain is derived against; injectable so a test can pin MamoruActionPolicyV3. */
export type RemoteRegistry = (chainId: number) => Registry

export const defaultRemoteRegistry: RemoteRegistry = registryFor

/** The offer is the remote Safe of `base`'s keys, on a chain the Worker knows. Throws (ReasonError REMOTE_SAFE_MISMATCH or any) when it is not. */
export function verifyRemote(base: Pick<AccountContext, 'address' | 'owners' | 'saltNonce' | 'passkey'>, offer: RemoteOffer, registryOf: RemoteRegistry = defaultRemoteRegistry): void {
  const spec = offer?.spec
  if (!spec || !REMOTE_CHAINS.includes(offer.chainId) || spec.chainId !== offer.chainId) throw new ReasonError('REMOTE_SAFE_MISMATCH', `remote Safe on chain ${offer?.chainId}: not a chain Mamoru provisions`)
  // otto/mamoru#293: a V4 remote (the new Safe of a migrated account, or a migration step's destination): MamoruActionPolicyV4's
  // own derivation over the row's keys, home = this very account.
  if (isV4RemoteSpec(spec)) {
    const r = v4RemoteFromSpec(base, spec, registryOf(offer.chainId), BASE_CHAIN_ID)
    if (r.address.toLowerCase() !== String(offer.address).toLowerCase()) throw new ReasonError('REMOTE_SAFE_MISMATCH', `V4 remote Safe ${offer.address} is not the one these keys give (${r.address})`)
    return
  }
  assertRemoteSafe(remoteInput(base, spec, registryOf(offer.chainId)), offer.address as Address)
}

/** `offer` if the body carries a well-formed `remote` (at the top, as an OwnerTxToSign, or under `ownerTx`, as a plan does); undefined if there is none. */
export function remoteOf(body: unknown): RemoteOffer | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const b = body as { remote?: unknown; ownerTx?: { remote?: unknown } | null }
  return (b.remote ?? b.ownerTx?.remote ?? undefined) as RemoteOffer | undefined
}

const SPEC_KEYS: readonly (keyof RemoteSpec)[] = ['chainId', 'policyId', 'sessionKey', 'validAfter', 'validUntil', 'capUsdc']
const sameSpec = (a: RemoteSpec, b: RemoteSpec) => SPEC_KEYS.every((k) => String(a[k]).toLowerCase() === String(b[k]).toLowerCase())

export type RemoteUpsert = 'inserted' | 'unchanged' | 'kept' | 'withheld'

/**
 * The owner's account row on `offer.chainId`, from the Base row `base` and a remote Safe already verified against it
 * (verifyRemote), under `remoteAccountKey`. Absent: inserted. Present with the same address and spec: nothing. Any other
 * row (another remote Safe, or one of the old same-address rows the migration removes): left as it is and logged, never
 * silently repointed.
 */
export async function upsertRemoteSleeve(db: Db, base: AccountRow, offer: RemoteOffer, now: Date): Promise<RemoteUpsert> {
  if (base.chain_id !== BASE) throw new Error('upsertRemoteSleeve: needs the Base account row')
  // otto/mamoru#512: no remote row for an account with a recovery guardian. otto/mamoru#508: its V4 remote may exist (it
  // takes the guardian from its presigned transaction, and the home sends it nothing until it holds it) but gets no row
  // here. The funding read offers only a design-C remote today, so no V4 remote of anyone is written by it, and a V4
  // remote's views and exits go through the home row; this keeps it so if that changes. A design-C remote has no path.
  if (base.guardian) {
    if (isV4RemoteSpec(offer.spec)) return 'withheld'
    throw new Error('upsertRemoteSleeve: an account with a recovery guardian has no design-C remote Safe')
  }
  const existing = () => db.prepare('SELECT * FROM accounts WHERE user_id = ? AND chain_id = ?').bind(base.user_id, offer.chainId).first<AccountRow>()
  const found = await existing()
  if (found) return reconcile(db, found, offer)
  try {
    await db
      .prepare(
        `INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y,
          salt_nonce, preset, policy_version, recovery_ack_at, created_at, env, is_test, remote_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        // The key the Base and remote operators name this Safe by (remoteAccountKey): derived, so all three agree.
        remoteAccountKey(base.account_key, offer.chainId), base.user_id, offer.chainId, offer.address, base.owners_json, base.passkey_credential_id, base.passkey_x, base.passkey_y,
        base.salt_nonce, base.preset, base.policy_version, null, now.toISOString(), base.env, base.is_test, JSON.stringify(offer.spec),
      )
      .run()
    return 'inserted'
  } catch (e) {
    if (!/UNIQUE constraint failed/i.test(e instanceof Error ? e.message : String(e))) throw e
    // Lost a race (another tab, another poll): judge against the row that won.
    const won = await existing()
    if (!won) {
      console.error(`remote Safe ${offer.address} on ${offer.chainId} not stored: its address or passkey is already another account's`)
      return 'kept'
    }
    return reconcile(db, won, offer)
  }
}

async function reconcile(_db: Db, found: AccountRow, offer: RemoteOffer): Promise<RemoteUpsert> {
  const stored = found.remote_json ? (JSON.parse(found.remote_json) as RemoteSpec) : null
  if (stored && found.address.toLowerCase() === offer.address.toLowerCase() && sameSpec(stored, offer.spec)) return 'unchanged'
  console.error(`remote Safe on ${offer.chainId} for ${found.account_key} not repointed: stored ${found.address}${stored ? '' : ' (no remote_json)'}, offered ${offer.address}`)
  return 'kept'
}
