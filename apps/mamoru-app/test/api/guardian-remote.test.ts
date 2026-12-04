// otto/mamoru#508: the Worker's rebuild of the operator's prepare for the guardian of a V4 remote: the remote is the one
// the row's keys give, the guardian is the row's, the transaction is exactly the guardian setup of that remote.
import { describe, expect, test } from 'bun:test'
import { getAddress, toHex, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { guardianSetupTx } from '@mamoru/account/guardian'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import { webAuthnSigner } from '@mamoru/account/safe'
import { v4RemoteFromSpec } from '@mamoru/account/remote'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../../packages/scenarios/webauthn/index.ts'
import { preparedRemoteGuardianMismatch } from '../../src/api/accounts/guardian.ts'
import { upsertRemoteSleeve } from '../../src/api/remote.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const FILE = getAddress('0x00000000000000000000000000000000000f11e0') as Address
const OTHER = getAddress('0x00000000000000000000000000000000000f11e1') as Address
const home = counterfactualAddress(accountSetup([SIGNER], 7n, webAuthnSigner(passkey.x, passkey.y), baseRegistry, [], FILE))
const row = {
  account_key: 'k',
  chain_id: 8453,
  address: home,
  owners_json: JSON.stringify([SIGNER]),
  passkey_credential_id: 'unit',
  passkey_x: toHex(passkey.x, { size: 32 }),
  passkey_y: toHex(passkey.y, { size: 32 }),
  salt_nonce: '7',
  remote_json: null,
  guardian: FILE,
} as unknown as AccountRow
const spec = { chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: getAddress('0x00000000000000000000000000000000005e55e5'), validAfter: 0, validUntil: 0, capUsdc: '1000000000', home, homeDomain: 6 }
const remote = v4RemoteFromSpec({ address: home, owners: [SIGNER], passkey: { credentialId: 'unit', x: row.passkey_x, y: row.passkey_y } }, spec, monadRegistry).address
const txJson = (t: { to: Address; data: Hex; operation: 0 | 1; nonce: bigint }) => ({ to: t.to, value: '0', data: t.data, operation: t.operation, nonce: t.nonce.toString() })
const presign = () => {
  const tx = v4RemoteGuardianTx({ address: remote }, [SIGNER], FILE, monadRegistry)
  return { chainId: 143, remote, guardian: FILE, step: 'presign', tx: txJson(tx), safeTxHash: v4RemoteGuardianHash({ address: remote, chainId: 143 }, [SIGNER], FILE, monadRegistry), offer: { chainId: 143, address: remote, spec } }
}

describe('Worker check of the remote guardian prepare (#508)', () => {
  test('passes exactly the presign, the setup at a nonce, and present/blocked with nothing to sign', () => {
    expect(preparedRemoteGuardianMismatch(row, presign())).toBeNull()
    const tx = guardianSetupTx(remote, FILE, 4n, { registry: monadRegistry })
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'setup', tx: txJson(tx), safeTxHash: safeTxHashOf(remote, 143, tx) })).toBeNull()
    const { tx: _t, safeTxHash: _h, ...bare } = presign()
    expect(preparedRemoteGuardianMismatch(row, { ...bare, step: 'present' })).toBeNull()
    expect(preparedRemoteGuardianMismatch(row, { ...bare, step: 'blocked', reason: 'RECOVERY_PENDING' })).toBeNull()
  })

  test('refuses another remote, guardian, transaction, hash or step', () => {
    expect(preparedRemoteGuardianMismatch({ ...row, guardian: null } as unknown as AccountRow, presign())).toBe('no guardian')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), guardian: OTHER })).toBe('another guardian')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), offer: { chainId: 143, address: OTHER, spec } })).toBe('not the remote of these keys')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), offer: { chainId: 143, address: remote, spec: { ...spec, sessionKey: OTHER } } })).toBe('not the remote of these keys')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), remote: OTHER })).toBe('another remote')
    const wrong = v4RemoteGuardianTx({ address: remote }, [SIGNER], OTHER, monadRegistry)
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), tx: txJson(wrong) })).toBe('not the remote guardian setup alone')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), tx: { ...presign().tx, nonce: '1' } })).toBe('not the remote guardian setup alone')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), safeTxHash: `0x${'00'.repeat(32)}` })).toBe('safeTxHash')
    const send: { to: Address; data: Hex; operation: 0; nonce: bigint } = { to: OTHER, data: '0x', operation: 0, nonce: 4n }
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'setup', tx: txJson(send), safeTxHash: safeTxHashOf(remote, 143, { ...send, value: 0n }) })).toBe('not the remote guardian setup alone')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'present' })).toBe('a transaction where none is signed')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'other' })).toBe('another step')
    expect(preparedRemoteGuardianMismatch(row, null)).toBe('no body')
  })
})

describe('no Worker row for a guardian account\'s remote (#508)', () => {
  test('its V4 remote is withheld (no row), a design-C one refused; the database is not touched', async () => {
    const db = new Proxy({}, { get: () => { throw new Error('the database was used') } }) as never
    expect(await upsertRemoteSleeve(db, row, { chainId: 143, address: remote, spec }, new Date())).toBe('withheld')
    await expect(upsertRemoteSleeve(db, row, { chainId: 143, address: remote, spec: { ...spec, policyId: 'x' } }, new Date())).rejects.toThrow('design-C')
  })
})
