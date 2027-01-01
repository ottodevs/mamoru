// otto/mamoru#508: the Worker's rebuild of the operator's prepare for the guardian of a V4 remote: the remote is the one
// the row's keys give, its guardians are the ones the home holds, the transaction is exactly the guardian setup of that remote.
import { describe, expect, test } from 'bun:test'
import { getAddress, toHex, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { safeTxHashOf } from '@mamoru/account/backup-owner'
import { guardianSetupTx, RECOVERY_MODULE } from '@mamoru/account/guardian'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import { webAuthnSigner } from '@mamoru/account/safe'
import { v4RemoteFromSpec } from '@mamoru/account/remote'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../../packages/scenarios/webauthn/index.ts'
import { preparedRemoteGuardianMismatch } from '../../src/api/accounts/guardian.ts'
import { upsertRemoteSleeve } from '../../src/api/remote.ts'
import { harness, ORIGIN, PASSKEY_A, register, sessionCookie } from './helpers.ts'
import { modulesAnswer } from './recovery-modules.ts'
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
const remote = v4RemoteFromSpec({ address: home, owners: [SIGNER], passkey: { credentialId: 'unit', x: row.passkey_x, y: row.passkey_y } }, spec, monadRegistry, 8453).address
const txJson = (t: { to: Address; data: Hex; operation: 0 | 1; nonce: bigint }) => ({ to: t.to, value: '0', data: t.data, operation: t.operation, nonce: t.nonce.toString() })
const presign = () => {
  const tx = v4RemoteGuardianTx({ address: remote }, [SIGNER], FILE, monadRegistry)
  return { chainId: 143, remote, guardian: FILE, step: 'presign', tx: txJson(tx), safeTxHash: v4RemoteGuardianHash({ address: remote, chainId: 143 }, [SIGNER], FILE, monadRegistry), offer: { chainId: 143, address: remote, spec } }
}

describe('Worker check of the remote guardian prepare (#508)', () => {
  test('passes exactly the presign, the setup at a nonce, and present/blocked with nothing to sign', () => {
    expect(preparedRemoteGuardianMismatch(row, presign(), [FILE])).toBeNull()
    const tx = guardianSetupTx(remote, FILE, 4n, { registry: monadRegistry })
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'setup', tx: txJson(tx), safeTxHash: safeTxHashOf(remote, 143, tx) }, [FILE])).toBeNull()
    const { tx: _t, safeTxHash: _h, ...bare } = presign()
    expect(preparedRemoteGuardianMismatch(row, { ...bare, step: 'present' }, [FILE])).toBeNull()
    expect(preparedRemoteGuardianMismatch(row, { ...bare, step: 'blocked', reason: 'RECOVERY_PENDING' }, [FILE])).toBeNull()
  })

  test('the file of the creation alone is enough while it is one of those to take, and no longer', () => {
    expect(preparedRemoteGuardianMismatch({ ...row, guardian: FILE }, presign(), [FILE, OTHER])).toBeNull()
    expect(preparedRemoteGuardianMismatch({ ...row, guardian: FILE }, presign(), [OTHER])).toBe('another guardian')
    expect(preparedRemoteGuardianMismatch({ ...row, guardian: null }, presign(), [FILE, OTHER])).toBe('another guardian')
  })

  test('refuses another remote, guardian, transaction, hash or step', () => {
    expect(preparedRemoteGuardianMismatch(row, presign(), [])).toBe('no guardian')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), guardian: OTHER }, [FILE])).toBe('another guardian')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), offer: { chainId: 143, address: OTHER, spec } }, [FILE])).toBe('not the remote of these keys')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), offer: { chainId: 143, address: remote, spec: { ...spec, sessionKey: OTHER } } }, [FILE])).toBe('not the remote of these keys')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), remote: OTHER }, [FILE])).toBe('another remote')
    const wrong = v4RemoteGuardianTx({ address: remote }, [SIGNER], OTHER, monadRegistry)
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), tx: txJson(wrong) }, [FILE])).toBe('not the remote guardian setup alone')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), tx: { ...presign().tx, nonce: '1' } }, [FILE])).toBe('not the remote guardian setup alone')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), safeTxHash: `0x${'00'.repeat(32)}` }, [FILE])).toBe('safeTxHash')
    const send: { to: Address; data: Hex; operation: 0; nonce: bigint } = { to: OTHER, data: '0x', operation: 0, nonce: 4n }
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'setup', tx: txJson(send), safeTxHash: safeTxHashOf(remote, 143, { ...send, value: 0n }) }, [FILE])).toBe('not the remote guardian setup alone')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'present' }, [FILE])).toBe('a transaction where none is signed')
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'other' }, [FILE])).toBe('another step')
    expect(preparedRemoteGuardianMismatch(row, null, [FILE])).toBe('no body')
    // The home was not read: what says that there is nothing to sign passes, and nothing else.
    const { tx: _, safeTxHash: __, ...bare } = presign()
    expect(preparedRemoteGuardianMismatch(row, { ...bare, step: 'present' }, null)).toBeNull()
    expect(preparedRemoteGuardianMismatch(row, { ...presign(), step: 'present' }, null)).toBe('a transaction where none is signed')
    for (const step of ['presign', 'setup', 'other']) expect(preparedRemoteGuardianMismatch(row, { ...presign(), step }, null)).toBe('a transaction for guardians that were not read')
  })
})

describe('no Worker row for a guardian account\'s remote (#508)', () => {
  test('its V4 remote is withheld (no row), a design-C one refused; the database is not touched', async () => {
    const db = new Proxy({}, { get: () => { throw new Error('the database was used') } }) as never
    expect(await upsertRemoteSleeve(db, row, { chainId: 143, address: remote, spec }, new Date())).toBe('withheld')
    await expect(upsertRemoteSleeve(db, row, { chainId: 143, address: remote, spec: { ...spec, policyId: 'x' } }, new Date())).rejects.toThrow('design-C')
  })
})

describe('the remote guardian prepare after a confirmed owner change (#508)', () => {
  const OPERATOR_SECRET = 'operator-secret-for-tests-only-0123456789'
  const WALLET = getAddress('0x00000000000000000000000000000000000ba0c0') as Address

  /** An operator that derives the remote over `owners` (the move's set), as the home operator does. */
  async function world(owners: (home: Address, rowOwners: Address[]) => Address[]) {
    const operatorFetch = async (url: string, init?: RequestInit) => {
      const ctx = JSON.parse(Buffer.from(String((init?.headers as Record<string, string>)['x-mamoru-account']), 'base64url').toString()) as { address: Address; owners: Address[]; passkey: { credentialId: string; x: Hex; y: Hex } }
      if (!url.endsWith('/guardian/remote/prepare')) return Response.json({ step: 'present' })
      const set = owners(ctx.address, ctx.owners)
      const sp = { ...spec, home: ctx.address }
      const r = v4RemoteFromSpec({ address: ctx.address, owners: set, passkey: ctx.passkey }, sp, monadRegistry, 8453).address
      const tx = v4RemoteGuardianTx({ address: r }, set, FILE, monadRegistry)
      return Response.json({ chainId: 143, remote: r, guardian: FILE, step: 'presign', tx: txJson(tx), safeTxHash: v4RemoteGuardianHash({ address: r, chainId: 143 }, set, FILE, monadRegistry), offer: { chainId: 143, address: r, spec: sp } })
    }
    /** Its home holds the file, as both providers say. */
    const chainFetch = async (_url: string, init: RequestInit) => {
      const { id, params } = JSON.parse(String(init.body)) as { id: number; params: [{ data: Hex }] }
      return Response.json({ jsonrpc: '2.0', id, result: modulesAnswer(params[0].data, { [RECOVERY_MODULE.toLowerCase()]: { guardians: [FILE] } }) })
    }
    const h = harness(() => new Date('2026-12-04T10:00:00Z'), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET, BASE_RPC_URLS: 'https://one.test/rpc,https://two.test/rpc' }, operatorFetch, chainFetch })
    const res = await register(h, PASSKEY_A)
    const cookie = sessionCookie(res)
    const acc = (await res.json()) as { accountKey: string; address: Address }
    // The account was created with its recovery file as guardian (#512).
    await h.env.DB.prepare('UPDATE accounts SET guardian = ? WHERE account_key = ?').bind(FILE, acc.accountKey).run()
    const prepare = () => h.app.request(`${ORIGIN}/api/accounts/${encodeURIComponent(acc.accountKey)}/guardian/remote/prepare`, { method: 'POST', body: '{}', headers: { cookie, origin: ORIGIN, 'content-type': 'application/json' } }, h.env)
    const confirm = async (set: Address[] | null) => {
      await h.env.DB.prepare('INSERT INTO account_owner_sets (account_key, backup, backup_kind, verified_at, owners_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)').bind(acc.accountKey, WALLET, 'wallet', '2026-12-04T09:00:00Z', set ? JSON.stringify(set) : null, '2026-12-04T09:00:00Z').run()
    }
    return { prepare, confirm }
  }
  const status = async (r: Response) => ({ status: r.status, code: r.status === 200 ? undefined : ((await r.json()) as { code?: string }).code })

  test('before any owner change: the remote of the created owners passes', async () => {
    const w = await world((_h, rowOwners) => rowOwners)
    expect(await status(await w.prepare())).toEqual({ status: 200, code: undefined })
  })

  test('guardian account, owner change confirmed: the prepare for the new set\'s remote passes; the old set\'s is refused', async () => {
    const moved = await world((_h, rowOwners) => [WALLET, ...rowOwners])
    await moved.confirm([WALLET, SIGNER])
    expect(await status(await moved.prepare())).toEqual({ status: 200, code: undefined })
    const stale = await world((_h, rowOwners) => rowOwners)
    await stale.confirm([WALLET, SIGNER])
    expect(await status(await stale.prepare())).toEqual({ status: 502, code: 'BUILD_MISMATCH' })
  })

  test('a proven backup not confirmed yet (no recorded set): the created owners still decide', async () => {
    const w = await world((_h, rowOwners) => rowOwners)
    await w.confirm(null)
    expect((await w.prepare()).status).toBe(200)
  })
})
