import { describe, expect, test } from 'bun:test'
import { getAddress, recoverAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { GuardianError, RECOVERY_MODULE, recoveryHash } from './index.ts'
import { aloneRecoveryMessage, aloneRecoveryOf, aloneRequestHash, askedAloneOf, ownerSetOf, sameOwnerSet, verifyAloneRecovery, type AloneRecovery, type AloneRecoveryText } from './recovery-alone.ts'
import { everyRecoveryMessage, fileProofMessage, verifyFileProof } from './recovery-every.ts'

// otto/mamoru#613 (spec 018 RC-37): what a recovery file signs to give one Safe that was left behind the owners that the home has.

const file = privateKeyToAccount(`0x5a7e${'11'.repeat(30)}`)
const stranger = privateKeyToAccount(`0x5a7e${'22'.repeat(30)}`)
const at = (end: string) => getAddress(`0x5a7e${'00'.repeat(17)}${end}`) as Address
const [SAFE, MONAD, NEW, K2] = [at('01'), at('02'), at('aa'), at('ab')] as [Address, Address, Address, Address]
const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
const WEEK = 7 * 86_400
const T0 = Date.parse('2026-12-30T10:00:00.000Z')
const alone: AloneRecovery = { target: { chainId: 1, safe: SAFE, module: LONG, waitSeconds: 2 * WEEK, recoveryNonce: '4' }, owners: [NEW, K2], threshold: 1 }
const text: AloneRecoveryText = { domain: 'app.mamoru.lol', account: SAFE, guardian: file.address, nonce: 'n'.repeat(43), issuedAt: '2026-12-30T10:00:00.000Z', ...alone }
const signed = async (message: string, key = file) => ({ message, signature: await key.signMessage({ message }) })

describe('one Safe recovered alone (#613)', () => {
  test('the text names the Safe, its wait and every owner it will have, in the order that the request has them', () => {
    expect(aloneRecoveryMessage(text).split('\n')).toEqual([
      'app.mamoru.lol wants you to recover one account that was left behind, with your recovery file:',
      file.address,
      '',
      'After its wait its only owners are those below, the ones that your account on Base has. Until then an owner it has now can cancel it.',
      '',
      `Account: ${SAFE}`,
      `Recover on Ethereum (1): ${SAFE} after 14 days`,
      `Owner: ${NEW}`,
      `Owner: ${K2}`,
      'Owners that sign: 1 of 2',
      `Nonce: ${text.nonce}`,
      'Issued At: 2026-12-30T10:00:00.000Z',
    ])
    const { chainId, safe, module } = alone.target
    expect(aloneRequestHash({ ...alone, threshold: 2 })).toBe(recoveryHash({ chainId, safe, module, newOwners: [NEW, K2], newThreshold: 2n, nonce: 4n }))
    expect(aloneRequestHash({ ...alone, owners: [K2, NEW] })).not.toBe(aloneRequestHash(alone))
  })

  test('only the file signs it, for that text, in time, and it is neither of the other two texts', async () => {
    const ok = await signed(aloneRecoveryMessage(text))
    await verifyAloneRecovery(ok, text, T0)
    for (const over of [{ owners: [NEW] }, { owners: [K2, NEW] }, { threshold: 2 }, { target: { ...alone.target, waitSeconds: WEEK } }, { target: { ...alone.target, chainId: 143 as const } }, { nonce: 'm'.repeat(43) }]) {
      await expect(verifyAloneRecovery(ok, { ...text, ...over }, T0)).rejects.toThrow('not this request')
    }
    await expect(verifyAloneRecovery(await signed(aloneRecoveryMessage(text), stranger), text, T0)).rejects.toThrow('not signed by this recovery file')
    await expect(verifyAloneRecovery(ok, text, T0 + 24 * 3_600_000)).rejects.toThrow('expired')
    await expect(verifyAloneRecovery(ok, { ...text, target: { ...alone.target, chainId: 8453 } }, T0)).rejects.toThrow('does not name this account')
    await expect(verifyFileProof(ok, text, T0)).rejects.toThrow('not this request')
    await expect(verifyAloneRecovery(await signed(fileProofMessage(text)), text, T0)).rejects.toThrow('not this request')
    const every = everyRecoveryMessage({ ...text, newOwner: NEW, targets: [{ chainId: 8453, safe: SAFE, waitSeconds: WEEK }], leftOut: [] })
    await expect(verifyAloneRecovery(await signed(every), text, T0)).rejects.toThrow('not this request')
    expect(await recoverAddress({ hash: aloneRequestHash(alone), signature: await file.sign({ hash: aloneRequestHash(alone) }) })).toBe(file.address)
  })

  test('no text is built for the home, for another address on Ethereum, for no owner or one named twice, or for a threshold they do not reach', () => {
    const { target } = alone
    const bad: Partial<AloneRecoveryText>[] = [
      { target: { ...target, chainId: 8453 } },
      { target: { ...target, chainId: 10 as never } },
      { target: { ...target, safe: MONAD } },
      { target: { ...target, waitSeconds: 0 } },
      { owners: [] },
      { owners: [NEW, NEW.toLowerCase() as Address] },
      { owners: Array.from({ length: 11 }, (_, i) => at((16 + i).toString(16))) },
      { threshold: 0 },
      { threshold: 3 },
      { threshold: 1.5 },
      { domain: 'app.mamoru.lol\nOwner' },
      { nonce: `${'n'.repeat(20)}\nOwner` },
    ]
    for (const [i, over] of bad.entries()) expect([i, (() => { try { return aloneRecoveryMessage({ ...text, ...over }) } catch (e) { return e instanceof GuardianError ? 'none' : e } })()]).toEqual([i, 'none'])
  })

  test('the answer of the operator is taken for the Safe that was asked for, on a module of its network with its wait', () => {
    const asked = { chainId: 1 as const, safe: SAFE }
    expect(aloneRecoveryOf(JSON.parse(JSON.stringify(alone)), asked)).toEqual(alone)
    const { target } = alone
    const bad = [
      null,
      {},
      { ...alone, target: null },
      { ...alone, target: { ...target, safe: MONAD } },
      { ...alone, target: { ...target, chainId: 143 } },
      { ...alone, target: { ...target, module: stranger.address } },
      { ...alone, target: { ...target, waitSeconds: WEEK } },
      { ...alone, target: { ...target, recoveryNonce: 4 } },
      { ...alone, owners: ['0x'] },
      { ...alone, owners: [NEW, K2, '0x'] },
      { ...alone, owners: [] },
      { ...alone, owners: undefined },
      { ...alone, threshold: '1' },
    ]
    for (const [i, raw] of bad.entries()) expect([i, aloneRecoveryOf(raw, asked)]).toEqual([i, null])
    // Monad has no Safe with the 14 days.
    expect(aloneRecoveryOf({ ...alone, target: { ...target, chainId: 143, safe: MONAD } }, { chainId: 143, safe: MONAD })).toBeNull()
    expect(aloneRecoveryOf({ ...alone, target: { chainId: 143, safe: MONAD, module: RECOVERY_MODULE, waitSeconds: WEEK, recoveryNonce: '0' } }, { chainId: 143, safe: MONAD })?.target.module).toBe(RECOVERY_MODULE)
  })

  test('which Safe can be asked for, and when two sets of owners are the same', () => {
    expect([askedAloneOf({ chainId: 1, safe: SAFE.toLowerCase() }, SAFE), askedAloneOf({ chainId: 143, safe: MONAD }, SAFE)]).toEqual([{ chainId: 1, safe: SAFE }, { chainId: 143, safe: MONAD }])
    for (const raw of [null, { chainId: 8453, safe: SAFE }, { chainId: 1, safe: MONAD }, { chainId: '1', safe: SAFE }, { chainId: 10, safe: SAFE }, { chainId: 1, safe: 'x' }]) expect(askedAloneOf(raw, SAFE)).toBeNull()
    const set = ownerSetOf({ owners: [NEW.toLowerCase(), K2], threshold: 1 })!
    expect(set).toEqual({ owners: [NEW, K2], threshold: 1 })
    expect([{ owners: [K2, NEW], threshold: 1 }, { owners: [K2, NEW], threshold: 2 }, { owners: [NEW], threshold: 1 }, { owners: [NEW, SAFE], threshold: 1 }, { owners: [NEW, K2, SAFE], threshold: 1 }].map((s) => sameOwnerSet(set, s))).toEqual([true, false, false, false, false])
  })
})
