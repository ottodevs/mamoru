import { describe, expect, test } from 'bun:test'
import { getAddress, recoverMessageAddress, recoverTypedDataAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash, recoveryTypedData } from '@mamoru/account/guardian'
import type { SafeChainId } from '@mamoru/account/guardian/every-safe'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { everyRecoveryMessage, fileProofMessage, type RecoveryTargets } from '@mamoru/account/guardian/recovery-every'
import { assertNewPasskey, checkPrepared, RecoveryRequestError, startEveryRecovery, startRecoveryWithFile, type RecoveryChallenge } from '../../src/web/lib/guardian-recovery.ts'
import { createRecoveryFile } from '../../src/web/lib/recovery-file.ts'
import type { Named } from '../../src/web/lib/recovery-nodes.ts'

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
    const read: unknown[] = []
    let says: boolean | Error = true
    const chain = async (named: Named, guardian: Address) => {
      read.push([named, guardian])
      if (says instanceof Error) throw says
      return { same: says, unread: [] }
    }
    const done = await startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, chain, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) })
    expect(done.state).toBe('requested')
    expect(calls.map((x) => x.path)).toEqual(['/api/recovery/challenge', '/api/recovery/prepare', '/api/recovery/request'])
    expect((calls[1]!.body.newPasskey as { assertion: unknown }).assertion).toEqual({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' })
    const proof = calls[1]!.body.proof as { message: string; signature: Hex }
    expect(proof.message).toContain(`New owner: ${owner}`)
    expect(await recoverMessageAddress({ message: proof.message, signature: proof.signature })).toBe(f.address)
    const sig = calls[2]!.body.signature as Hex
    expect(await recoverTypedDataAddress({ ...recoveryTypedData({ chainId: 8453, safe: SAFE, newOwners: [owner], nonce: 2n, module: RECOVERY_MODULE }), signature: sig })).toBe(f.address)

    // otto/mamoru#642: Base says itself that this is the next request of this file there. When it does not, or nobody knows, nothing is signed.
    expect(read).toEqual([[{ targets: [{ chainId: 8453, safe: SAFE, module: RECOVERY_MODULE, recoveryNonce: '2' }] }, f.address]])
    for (const [other, code] of [[false, 'RECOVERY_NETWORKS_DIFFER'], [new Error('down'), 'CHAIN_UNREADABLE']] as const) {
      calls.length = 0
      says = other
      const e = await startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, chain, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) }).catch((x: unknown) => x)
      expect([(e as RecoveryRequestError).code, calls.map((x) => x.path)]).toEqual([code, ['/api/recovery/challenge', '/api/recovery/prepare']])
    }

    // The page speaks of Base: a request for another network is not signed.
    says = true
    calls.length = read.length = 0
    const onBase = prepared
    prepared = (body) => ({ ...onBase(body), chainId: 1, recoveryHash: recoveryHash({ chainId: 1, safe: SAFE, newOwners: [owner], nonce: 2n, module: RECOVERY_MODULE }) })
    const elsewhere = await startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, chain, assert: async () => ({ credentialId: NEW.credentialId, authenticatorData: 'AA', clientDataJSON: 'AA', signature: 'AA' }) }).catch((x: unknown) => x)
    expect([(elsewhere as RecoveryRequestError).code, calls.length, read]).toEqual(['BUILD_MISMATCH', 2, []])
    // And a challenge that names another one: the text that the file signs would name it. Neither the passkey nor the file signs anything.
    for (const chainIds of [[8453, 1], [1], [1, 8453], [], ['8453,1'], ['8453'], [[8453]], 8453, '8453', undefined]) {
      calls.length = 0
      c.chainIds = chainIds as number[]
      let prompts = 0
      const other = await startRecoveryWithFile({ account: SAFE, file: f.keystore, password: PASSWORD, newPasskey: NEW, host: 'app.mamoru.lol', post, chain, assert: async () => (prompts++, Promise.reject(new Error('asked'))) }).catch((e: unknown) => e)
      expect([chainIds, (other as RecoveryRequestError).code, calls.map((x) => x.path), prompts]).toEqual([chainIds, 'BUILD_MISMATCH', ['/api/recovery/challenge'], 0])
    }
    c.chainIds = [8453]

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

  // otto/mamoru#613: every Safe of the account from one opening. What is signed is what the browser builds from the list, for its own passkey.
  test('every Safe: the file is shown, what is left out is asked about, and each request is signed for the owner made here', async () => {
    const f = await createRecoveryFile(PASSWORD, { n: 2 ** 10 })
    const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
    const MONAD = getAddress(`0x5a7e${'00'.repeat(17)}ad`) as Address
    const c: RecoveryChallenge = { account: SAFE, chainIds: [8453], domain: 'app.mamoru.lol', waitSeconds: 7 * 86_400, rpId: 'app.mamoru.lol', nonce: 'n'.repeat(43), issuedAt: '2026-12-04T10:00:00.000Z' }
    const list: RecoveryTargets = {
      targets: [
        { chainId: 8453, safe: SAFE, module: RECOVERY_MODULE, waitSeconds: 7 * 86_400, recoveryNonce: '3' },
        { chainId: 1, safe: SAFE, module: LONG, waitSeconds: 14 * 86_400, recoveryNonce: '0' },
      ],
      leftOut: [{ chainId: 143, safe: MONAD, reason: 'no-file', hasMoney: true, moneyRead: true }],
    }
    const progress = { state: 'waiting', startedAt: '2026-12-04T10:00:00.000Z', readyAt: '1797588000', targets: [], leftOut: [] }
    let listed: unknown = list
    let started: unknown = { attempt: c.nonce, progress }
    const steps: string[] = []
    const bodies: Record<string, Record<string, unknown>> = {}
    const post = async (path: string, body: unknown) => {
      const step = path.split('/').at(-1)!
      steps.push(step)
      bodies[step] = body as Record<string, unknown>
      if (step === 'challenge') return c
      const said = step === 'targets' ? listed : started
      if (said instanceof Error) throw said
      return said
    }
    const asked: unknown[] = []
    let answer = true
    const read: unknown[] = []
    type Says = boolean | number[] | Error
    let says: Says = true
    /** What they say after the question, and after another one. */
    let then: Says[] = [true]
    const go = () =>
      startEveryRecovery({
        account: SAFE,
        file: f.keystore,
        password: PASSWORD,
        newPasskey: NEW,
        host: 'app.mamoru.lol',
        post,
        assert: async (_id, nonce) => {
          steps.push('passkey')
          return { credentialId: NEW.credentialId, authenticatorData: nonce, clientDataJSON: 'AA', signature: 'AA' }
        },
        preparing: () => void steps.push('used'),
        sending: (attempt) => void steps.push(`sending ${attempt === c.nonce}`),
        chain: async (named, guardian) => {
          const times = steps.filter((x) => x === 'left out?').length
          const now = times ? then[Math.min(times, then.length) - 1]! : says
          steps.push('networks')
          read.push([named, guardian])
          if (now instanceof Error) throw now
          return { same: now !== false, unread: (Array.isArray(now) ? now : []) as SafeChainId[] }
        },
        leaveOut: async (safes) => {
          steps.push('left out?')
          asked.push(safes)
          return answer
        },
      })
    expect(await go()).toEqual({ attempt: c.nonce, progress } as never)
    expect(steps).toEqual(['challenge', 'passkey', 'used', 'targets', 'networks', 'left out?', 'networks', 'sending true', 'start'])
    expect(asked).toEqual([[{ chainId: 143, network: 'Monad', safe: MONAD, reason: 'no-file', hasMoney: true, moneyRead: true }]])
    const said = { domain: c.domain, account: SAFE, guardian: f.address, nonce: c.nonce, issuedAt: c.issuedAt }
    const signer = async (p: unknown) => recoverMessageAddress(p as { message: string; signature: Hex })
    expect(bodies.targets).toEqual({ account: SAFE, nonce: c.nonce, guardian: f.address, proof: { message: fileProofMessage(said), signature: expect.any(String) as unknown as string } })
    expect(await signer(bodies.targets!.proof)).toBe(f.address)
    const { proof, requests, ...rest } = bodies.start as { proof: { message: string; signature: Hex }; requests: { chainId: number; safe: Address; signature: Hex }[] }
    expect(rest).toEqual({ account: SAFE, nonce: c.nonce, newPasskey: { ...NEW, assertion: { credentialId: NEW.credentialId, authenticatorData: c.nonce, clientDataJSON: 'AA', signature: 'AA' } } } as never)
    expect(proof.message).toBe(everyRecoveryMessage({ ...said, newOwner: owner, ...list }))
    expect(await signer(proof)).toBe(f.address)
    expect(requests.map((r) => [r.chainId, r.safe])).toEqual([[8453, SAFE], [1, SAFE]])
    for (const [i, t] of list.targets.entries()) {
      const { signature } = requests[i]!
      expect(await recoverTypedDataAddress({ ...recoveryTypedData({ chainId: t.chainId, safe: t.safe, newOwners: [owner], nonce: BigInt(t.recoveryNonce), module: t.module }), signature })).toBe(f.address)
    }

    // Every one that is signed for, each that stays behind, and for this file; once more after the question, which can wait for hours.
    expect(read).toEqual([[list, f.address], [list, f.address]])

    // No: nothing is signed or sent.
    const again = async () => {
      steps.length = asked.length = 0
      return go().then(() => 'ok', (e: { code?: string }) => e.code)
    }
    answer = false
    expect([await again(), steps.at(-1)]).toEqual(['RECOVERY_LEFT_OUT', 'left out?'])
    // otto/mamoru#642: a network says something else of a Safe than Mamoru, or nobody knows. Nobody is asked anything, and nothing is signed.
    answer = true
    for (const [other, code] of [[false, 'RECOVERY_NETWORKS_DIFFER'], [new Error('down'), 'CHAIN_UNREADABLE']] as const) {
      says = other
      expect([await again(), steps.at(-1), asked]).toEqual([code, 'networks', []])
      // They change, or go, while the person reads.
      says = true
      then = [other]
      expect([await again(), steps.slice(-3)]).toEqual([code, ['networks', 'left out?', 'networks']])
      then = [true]
    }
    answer = false
    // Nothing is left out, or one that was never set up and has nothing: nobody is asked, so its networks are once, and the text says it all the same.
    const [out] = list.leftOut
    for (const leftOut of [[], [{ ...out!, reason: 'not-deployed' as const, hasMoney: false }]]) {
      listed = { ...list, leftOut }
      expect([await again(), asked, steps.filter((s) => s === 'networks').length]).toEqual(['ok', [], 1])
      expect((bodies.start as { proof: { message: string } }).proof.message).toBe(everyRecoveryMessage({ ...said, newOwner: owner, ...list, leftOut }))
    }
    // A Safe that stays behind and that its network says nothing of holds nobody back: the person is told that it was not checked, whatever Mamoru says of it.
    const sibling = { ...out!, chainId: 1 as const, safe: SAFE }
    const empty = { reason: 'not-deployed' as const, hasMoney: false }
    listed = { targets: list.targets.slice(0, 1), leftOut: [{ ...sibling, ...empty }, { ...out!, ...empty }] }
    const told = () => (asked as { chainId: number; unread?: true }[][]).map((l) => l.map((s) => [s.chainId, s.unread]))
    says = [143]
    expect([await again(), told()]).toEqual(['RECOVERY_LEFT_OUT', [[[1, undefined], [143, true]]]])
    answer = true
    // Once, while it stays so, and no more when it answers in the end.
    for (const after of [[143], true] as Says[]) {
      then = [after]
      expect([await again(), told(), steps.filter((s) => s === 'networks').length]).toEqual(['ok', [[[1, undefined], [143, true]]], 2])
    }
    // Again for another one that stopped answering meanwhile, and not for the first one once more.
    then = [[1], [143]]
    expect([await again(), told(), steps.filter((s) => s === 'networks').length]).toEqual(['ok', [[[1, undefined], [143, true]], [[1, true], [143, undefined]]], 3])
    then = [false]
    expect([await again(), steps.at(-1)]).toEqual(['RECOVERY_NETWORKS_DIFFER', 'networks'])
    says = true
    then = [true]
    answer = false
    // One of them has: it is asked about all.
    listed = { targets: list.targets.slice(0, 1), leftOut: [{ ...out!, chainId: 1, safe: SAFE, hasMoney: false, moneyRead: undefined }, out] }
    expect([await again(), (asked as { chainId: number }[][]).map((l) => l.map((s) => s.chainId))]).toEqual(['RECOVERY_LEFT_OUT', [[1, 143]]])
    expect(read.at(-1)).toEqual([listed, f.address])
    // One that was set up, whatever it is said to hold: it can have what Mamoru does not read. One that was not, when there is money.
    for (const [reason, hasMoney] of [['other-guardians', false], ['no-file', false], ['no-passkey-signer', false], ['unread', false], ['not-deployed', true]] as const) {
      listed = { ...list, leftOut: [{ ...out!, reason, hasMoney }] }
      expect([await again(), (asked as { reason: string }[][]).map((l) => l.map((s) => s.reason))]).toEqual(['RECOVERY_LEFT_OUT', [[reason]]])
    }
    // A list that is not of this account, or a refusal of it.
    answer = true
    for (const [bad, code] of [[{ ...list, targets: [{ ...list.targets[0], safe: MONAD }] }, 'BUILD_MISMATCH'], [null, 'BUILD_MISMATCH'], [new RecoveryRequestError('RECOVERY_NOT_OFFERED', 'no'), 'RECOVERY_NOT_OFFERED']] as const) {
      listed = bad
      expect([await again(), steps.at(-1)]).toEqual([code, 'targets'])
    }
    listed = list
    // Refused by one of our own codes, or nobody knows.
    for (const [bad, code] of [
      [new RecoveryRequestError('RECOVERY_TARGET_REFUSED', 'no'), 'RECOVERY_TARGET_REFUSED'],
      [new RecoveryRequestError('RECOVERY_READ_UNAVAILABLE', 'no'), 'RECOVERY_READ_UNAVAILABLE'],
      [new RecoveryRequestError('RECOVERY_UNAVAILABLE', 'no'), 'RECOVERY_UNKNOWN'],
      [new RecoveryRequestError('SOMETHING_ELSE', 'no'), 'RECOVERY_UNKNOWN'],
      [null, 'RECOVERY_UNKNOWN'],
      [{ attempt: 7, progress }, 'RECOVERY_UNKNOWN'],
      [{ attempt: c.nonce, progress: { state: 'waiting' } }, 'RECOVERY_UNKNOWN'],
    ] as const) {
      started = bad
      expect([await again(), steps.at(-1)]).toEqual([code, 'start'])
    }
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
