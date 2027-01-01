import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { everyRecoveryMessage, fileProofMessage, recoversAlone, verifyEveryRecovery, verifyFileProof, type EveryRecoveryText, type ModuleOfSafe } from './recovery-every.ts'

// otto/mamoru#613 (spec 018 RC-20, RC-21): the two texts a recovery file signs for a recovery of every Safe of an account, to the
// letter: whoever signs one reads which Safe on which network, and which is left out.

const file = privateKeyToAccount(`0x5a7e${'11'.repeat(30)}`)
const stranger = privateKeyToAccount(`0x5a7e${'22'.repeat(30)}`)
const at = (end: string) => getAddress(`0x5a7e${'00'.repeat(17)}${end}`) as Address
const [SAFE, MONAD, REMOTE] = [at('01'), at('02'), at('03')] as [Address, Address, Address]
const WEEK = 7 * 86_400
const T0 = Date.parse('2026-12-30T10:00:00.000Z')
const text: EveryRecoveryText = {
  domain: 'app.mamoru.lol',
  account: SAFE,
  guardian: file.address,
  newOwner: at('aa'),
  nonce: 'n'.repeat(43),
  issuedAt: '2026-12-30T10:00:00.000Z',
  targets: [{ chainId: 8453, safe: SAFE, waitSeconds: WEEK }, { chainId: 143, safe: MONAD, waitSeconds: WEEK }, { chainId: 1, safe: SAFE, waitSeconds: 2 * WEEK }],
  leftOut: [{ chainId: 143, safe: REMOTE }],
}
const signed = async (message: string, key = file) => ({ message, signature: await key.signMessage({ message }) })

describe('the texts of a recovery of every Safe (#613)', () => {
  test('the proof that the file is held asks for nothing', async () => {
    expect(fileProofMessage(text).split('\n')).toEqual([
      'app.mamoru.lol asks if this is the recovery file of your Mamoru account:',
      file.address,
      '',
      'Signing this changes nothing. It shows which networks this file can recover.',
      '',
      `Account: ${SAFE}`,
      `Nonce: ${text.nonce}`,
      'Issued At: 2026-12-30T10:00:00.000Z',
    ])
    const ok = await signed(fileProofMessage(text))
    await verifyFileProof(ok, text, T0)
    // It is not the text that asks for the recovery, nor the other way round.
    await expect(verifyEveryRecovery(ok, text, T0)).rejects.toThrow('not this request')
    await expect(verifyFileProof(await signed(everyRecoveryMessage(text)), text, T0)).rejects.toThrow('not this request')
  })

  test('the request names every Safe with its network and wait, the home first, and each one that is left out; the order it is given in changes nothing', () => {
    const lines = everyRecoveryMessage(text).split('\n')
    expect(lines.slice(5)).toEqual([
      `Account: ${SAFE}`,
      `New owner: ${text.newOwner}`,
      `Recover on Base (8453): ${SAFE} after 7 days`,
      `Recover on Ethereum (1): ${SAFE} after 14 days`,
      `Recover on Monad (143): ${MONAD} after 7 days`,
      `Left out on Monad (143): ${REMOTE}`,
      `Nonce: ${text.nonce}`,
      'Issued At: 2026-12-30T10:00:00.000Z',
    ])
    const [home, monad, eth] = text.targets
    expect(everyRecoveryMessage({ ...text, targets: [home!, eth!, monad!] })).toBe(everyRecoveryMessage(text))
    const two = [{ chainId: 143 as const, safe: MONAD }, { chainId: 143 as const, safe: REMOTE }]
    expect(everyRecoveryMessage({ ...text, targets: [home!], leftOut: two })).toBe(everyRecoveryMessage({ ...text, targets: [home!], leftOut: [...two].reverse() }))
  })

  test('no text is built for another home, a Safe named twice, a network that is not one of them, no wait, or a site or nonce that would add a line', () => {
    const [home, monad] = text.targets
    const bad: Partial<EveryRecoveryText>[] = [
      { targets: [] },
      { targets: [monad!, home!] },
      { targets: [{ ...home!, safe: MONAD }] },
      { targets: [home!, home!] },
      { leftOut: [{ chainId: 143, safe: MONAD.toLowerCase() as Address }] },
      { leftOut: [{ chainId: 10 as never, safe: REMOTE }] },
      { targets: [{ ...home!, waitSeconds: 0 }] },
      { targets: [{ ...home!, waitSeconds: Number.NaN }] },
      { domain: 'app.mamoru.lol\nLeft out' },
      { nonce: `${'n'.repeat(20)}\nLeft out` },
    ]
    for (const over of bad) expect(() => everyRecoveryMessage({ ...text, ...over })).toThrow()
    for (const over of bad.slice(-2)) expect(() => fileProofMessage({ ...text, ...over })).toThrow()
  })

  // The one rule of the operator and of the browser: with two, a reason that is so could be refused at each try.
  test('the file recovers a Safe by itself: one module on, one approval, and nobody there but the file and a Safe of the team', () => {
    const [FILE, TEAM, OTHER] = ['f1', '7e', '0e'].map((x) => getAddress(`0x5a7e${x.repeat(18)}`)) as [Address, Address, Address]
    const on = { on: true, guardians: [FILE], threshold: 1n }
    const off = { ...on, on: false }
    const cases: [ModuleOfSafe[], boolean][] = [
      [[on], true],
      [[off, on], true],
      [[{ ...on, guardians: [TEAM, FILE] }], true],
      [[], false],
      [[off], false],
      [[on, on], false],
      [[on, { ...on, guardians: [] }], false],
      [[{ ...on, threshold: 2n }], false],
      [[{ ...on, threshold: 0n }], false],
      [[{ ...on, guardians: [] }], false],
      [[{ ...on, guardians: [TEAM] }], false],
      [[{ ...on, guardians: [FILE, OTHER] }], false],
      [[{ ...on, guardians: [FILE, TEAM, OTHER] }], false],
    ]
    for (const [modules, alone] of cases) expect([modules, recoversAlone(modules, FILE.toLowerCase() as Address, (g) => g === TEAM)]).toEqual([modules, alone])
  })

  test('only this text, signed by this file, not long ago', async () => {
    const ok = await signed(everyRecoveryMessage(text))
    await verifyEveryRecovery(ok, text, T0)
    await verifyEveryRecovery(ok, text, T0 + 9 * 60_000)
    await expect(verifyEveryRecovery(ok, { ...text, leftOut: [] }, T0)).rejects.toThrow('not this request')
    await expect(verifyEveryRecovery(ok, { ...text, targets: [] }, T0)).rejects.toThrow('does not name this account')
    await expect(verifyEveryRecovery(ok, text, T0 + 11 * 60_000)).rejects.toThrow('expired')
    await expect(verifyEveryRecovery(ok, text, T0 - 2 * 60_000)).rejects.toThrow('expired')
    await expect(verifyEveryRecovery(await signed(ok.message, stranger), text, T0)).rejects.toThrow('not signed by this recovery file')
    for (const signature of ['0x00', undefined, `0x${'00'.repeat(65)}`]) await expect(verifyEveryRecovery({ message: ok.message, signature }, text, T0)).rejects.toThrow(/not signed|could not be read/)
    await expect(verifyEveryRecovery({ message: undefined, signature: ok.signature }, text, T0)).rejects.toThrow('not signed')
  })
})
