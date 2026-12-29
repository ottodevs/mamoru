import { describe, expect, test } from 'bun:test'
import { getAddress, recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash, recoveryTypedData } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { assertNewPasskey, checkPrepared, RecoveryRequestError, startRecoveryWithFile, type RecoveryChallenge } from '../../src/web/lib/guardian-recovery.ts'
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
    const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', waitSeconds: 7 * 86_400, rpId: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    const calls: { path: string; body: Record<string, unknown> }[] = []
    let prepared = (body: Record<string, unknown>) => ({ prepareId: 'ab'.repeat(16), chainId: 8453, safe: SAFE, guardian: body.guardian, newOwner: owner, recoveryNonce: '2', recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 2n, module: RECOVERY_MODULE }), expiresAt: 'x' })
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
    expect(await recoverTypedDataAddress({ ...recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 2n, module: RECOVERY_MODULE }), signature: sig })).toBe(f.address)

    // A prepare for another owner: nothing is signed, no request is sent.
    calls.length = 0
    prepared = (body) => ({ prepareId: 'ab'.repeat(16), chainId: 8453, safe: SAFE, guardian: body.guardian, newOwner: SAFE, recoveryNonce: '2', recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [SAFE], nonce: 2n, module: RECOVERY_MODULE }), expiresAt: 'x' })
    await expect(startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) })).rejects.toBeInstanceOf(RecoveryRequestError)
    expect(calls.map((x) => x.path)).toEqual(['/api/recovery/challenge', '/api/recovery/prepare'])
    // A challenge for another site: nothing is opened or signed.
    calls.length = 0
    await expect(startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'beta.mamoru.lol', post, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) })).rejects.toBeInstanceOf(RecoveryRequestError)
    expect(calls.map((x) => x.path)).toEqual(['/api/recovery/challenge'])
  })

  test('checkPrepared: the hash the browser computes must match', () => {
    const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', waitSeconds: 7 * 86_400, rpId: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: 'x' }
    const ok = { prepareId: 'p', chainId: 8453, safe: SAFE, guardian: SAFE, newOwner: owner, recoveryNonce: '0', recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 0n, module: RECOVERY_MODULE }), expiresAt: 'x' }
    expect(() => checkPrepared(ok, c, SAFE, owner)).not.toThrow()
    expect(() => checkPrepared({ ...ok, recoveryNonce: '1' }, c, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...ok, chainId: 143 }, c, SAFE, owner)).toThrow()
    // otto/mamoru#615: the hash is of the module it names, one of the network's.
    const LONG = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b' as const
    const long = { ...ok, module: LONG, waitSeconds: 14 * 86_400, recoveryHash: recoveryHash({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 0n, module: LONG }) }
    const c14 = { ...c, waitSeconds: 14 * 86_400 }
    expect(() => checkPrepared(long, c14, SAFE, owner)).not.toThrow()
    // A module with no wait beside it, and an answer from before either was said.
    expect(() => checkPrepared({ ...long, waitSeconds: undefined }, c14, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...long, module: undefined }, c, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...ok, module: LONG }, c14, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...long, module: owner }, c14, SAFE, owner)).toThrow()
    // The wait the file's text said is the one of that module, whatever each of them claims.
    expect(() => checkPrepared(long, c, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...long, waitSeconds: 7 * 86_400 }, c, SAFE, owner)).toThrow()
    expect(() => checkPrepared({ ...long, waitSeconds: 7 * 86_400 }, c14, SAFE, owner)).toThrow()
    expect(() => checkPrepared(ok, c14, SAFE, owner)).toThrow()
  })

  test('assertNewPasskey asks the authenticator with the server\'s rpId and the nonce\'s bytes, and maps a cancel to RecoveryRequestError', async () => {
    const g = globalThis as Record<string, unknown>
    const saved = { nav: g.navigator, pkc: g.PublicKeyCredential }
    const asked: { rpId?: string; challenge?: Uint8Array; allow?: Uint8Array }[] = []
    let behaviour: 'ok' | 'cancel' | 'fail' = 'ok'
    const bytes = (s: string) => new TextEncoder().encode(s).buffer
    Object.defineProperty(globalThis, 'PublicKeyCredential', { value: class {}, configurable: true, writable: true })
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      writable: true,
      value: {
        credentials: {
          get: async (o: { publicKey: { rpId: string; challenge: Uint8Array; allowCredentials: { id: Uint8Array }[] } }) => {
            asked.push({ rpId: o.publicKey.rpId, challenge: new Uint8Array(o.publicKey.challenge), allow: new Uint8Array(o.publicKey.allowCredentials[0]!.id) })
            if (behaviour === 'cancel') throw new DOMException('cancelled', 'NotAllowedError')
            if (behaviour === 'fail') throw new DOMException('bad', 'InvalidStateError')
            return { rawId: new Uint8Array([1, 2, 3]).buffer, response: { authenticatorData: bytes('ad'), clientDataJSON: bytes('cd'), signature: bytes('sg') } }
          },
        },
      },
    })
    try {
      const nonce = Buffer.from(new Uint8Array(32).fill(7)).toString('base64url')
      const a = await assertNewPasskey(NEW.credentialId, nonce, 'beta.mamoru.lol')
      expect(asked[0]!.rpId).toBe('beta.mamoru.lol')
      expect(Buffer.from(asked[0]!.challenge!).toString('base64url')).toBe(nonce)
      expect(Buffer.from(asked[0]!.allow!).toString('base64url')).toBe(NEW.credentialId)
      expect(a).toEqual({ credentialId: 'AQID', authenticatorData: Buffer.from('ad').toString('base64url'), clientDataJSON: Buffer.from('cd').toString('base64url'), signature: Buffer.from('sg').toString('base64url') })
      behaviour = 'cancel'
      const cancelled = await assertNewPasskey(NEW.credentialId, nonce, 'app.mamoru.lol').catch((e: unknown) => e)
      expect(cancelled).toBeInstanceOf(RecoveryRequestError)
      expect((cancelled as RecoveryRequestError).code).toBe('PASSKEY_CANCELLED')
      behaviour = 'fail'
      expect(((await assertNewPasskey(NEW.credentialId, nonce, 'app.mamoru.lol').catch((e: unknown) => e)) as RecoveryRequestError).code).toBe('PASSKEY_FAILED')
    } finally {
      Object.defineProperty(globalThis, 'navigator', { value: saved.nav, configurable: true, writable: true })
      Object.defineProperty(globalThis, 'PublicKeyCredential', { value: saved.pkc, configurable: true, writable: true })
    }
  })

  test('startRecoveryWithFile asks the new passkey with the challenge\'s rpId', async () => {
    const f = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', waitSeconds: 7 * 86_400, rpId: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    const seen: string[] = []
    const post = async (path: string) => {
      if (path.endsWith('/challenge')) return c
      throw new RecoveryRequestError('STOP', 'stop here')
    }
    await startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, assert: async (_id, _n, rpId) => (seen.push(rpId), { credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) }).catch(() => null)
    expect(seen).toEqual(['app.mamoru.lol'])
  })
})
