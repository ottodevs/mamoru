import { describe, expect, test } from 'bun:test'
import { getAddress, recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { recoveryHash, recoveryTypedData } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { checkPrepared, RecoveryRequestError, startRecoveryWithFile, type RecoveryChallenge } from '../../src/web/lib/guardian-recovery.ts'
import { createRecoveryFile } from '../../src/web/lib/recovery-file.ts'

// otto/mamoru#497: the browser side of a recovery with the recovery file. The file is opened once; the request text and
// the module's EIP-712 request are signed with its key only after what Mamoru prepared is checked to be that request.

const SAFE = getAddress('0x00000000000000000000000000000000005afe97') as Address
const NEW = { credentialId: 'bmV3LXBhc3NrZXktb24tbmV3LWRldmljZQ', x: '0xb0c9b23dbe2da93634265119a5f60ff0e0ff38695b6214b4bc934a4fe8a43124' as Hex, y: '0xbbdfe38eb01ecd82ffa5b6dc3d139f4c5f2bc579e8cb8ff24a317bf5f5fca859' as Hex }
const owner = recoveryPasskeyOwner(BigInt(NEW.x), BigInt(NEW.y)).address
const PASSWORD = 'correct horse battery staple'

describe('recovery with the recovery file, browser (#497)', () => {
  test('signs the request text and the EIP-712 request with the file, for the new passkey; never another prepare', async () => {
    const f = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    const calls: { path: string; body: Record<string, unknown> }[] = []
    let prepared = (body: Record<string, unknown>) => ({ prepareId: 'ab'.repeat(16), chainId: 8453, safe: SAFE, guardian: body.guardian, newOwner: owner, recoveryNonce: '2', recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 2n }), expiresAt: 'x' })
    const post = async (path: string, body: unknown) => {
      calls.push({ path, body: body as Record<string, unknown> })
      if (path.endsWith('/challenge')) return c
      if (path.endsWith('/prepare')) return prepared(body as Record<string, unknown>)
      return { state: 'requested', chainId: 8453, safe: SAFE, newOwner: owner, executeAfter: '1765447200' }
    }
    const done = await startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) })
    expect(done.state).toBe('requested')
    expect(calls.map((x) => x.path)).toEqual(['/api/recovery/challenge', '/api/recovery/prepare', '/api/recovery/request'])
    expect((calls[1]!.body.newPasskey as { assertion: unknown }).assertion).toEqual({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' })
    const proof = calls[1]!.body.proof as { message: string; signature: Hex }
    expect(proof.message).toContain(`New owner: ${owner}`)
    expect(await recoverMessageAddress({ message: proof.message, signature: proof.signature })).toBe(f.address)
    const sig = calls[2]!.body.signature as Hex
    expect(await recoverTypedDataAddress({ ...recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 2n }), signature: sig })).toBe(f.address)

    // A prepare for another owner: nothing is signed, no request is sent.
    calls.length = 0
    prepared = (body) => ({ prepareId: 'ab'.repeat(16), chainId: 8453, safe: SAFE, guardian: body.guardian, newOwner: SAFE, recoveryNonce: '2', recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [SAFE], nonce: 2n }), expiresAt: 'x' })
    await expect(startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) })).rejects.toBeInstanceOf(RecoveryRequestError)
    expect(calls.map((x) => x.path)).toEqual(['/api/recovery/challenge', '/api/recovery/prepare'])
    // A challenge for another site: nothing is opened or signed.
    calls.length = 0
    await expect(startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'beta.mamoru.lol', post, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) })).rejects.toBeInstanceOf(RecoveryRequestError)
    expect(calls.map((x) => x.path)).toEqual(['/api/recovery/challenge'])
  })

  test('checkPrepared: the hash the browser computes must match', () => {
    const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: 'x' }
    const ok = { prepareId: 'p', chainId: 8453, safe: SAFE, guardian: SAFE, newOwner: owner, recoveryNonce: '0', recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 0n }), expiresAt: 'x' }
    expect(() => checkPrepared(ok, c, SAFE, owner)).not.toThrow()
    expect(() => checkPrepared({ ...ok, recoveryNonce: '1' }, c, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...ok, chainId: 143 }, c, SAFE, owner)).toThrow()
  })
})
