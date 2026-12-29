import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianChangeTx, guardianSetupTx, RECOVERY_MODULE } from '@mamoru/account/guardian'
import type { Address } from '@mamoru/domain'
import { baseRegistry } from '@mamoru/registry'
import { checkPrepared, type GuardianToSign } from '../../src/web/lib/guardian.ts'

// otto/mamoru#512: the browser checks a guardian prepare again before the passkey is asked.
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const FILE = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
/** As the operator answers: a setup names its guardian. */
const as = (action: 'setup' | 'cancel', tx: ReturnType<typeof cancelRecoveryTx>, guardian = FILE): GuardianToSign => ({
  prepareId: 'p',
  action,
  safe: SAFE,
  chainId: 8453,
  safeTxHash: safeTxHashOf(SAFE, 8453, tx),
  tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
  ...(action === 'setup' ? { guardian } : {}),
  expiresAt: 'x',
})

describe('guardian prepare, checked in the browser', () => {
  test('exactly the setup for this file, or exactly the cancel, on this Safe', () => {
    expect(() => checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, FILE)).not.toThrow()
    expect(() => checkPrepared(as('cancel', cancelRecoveryTx(2n)), SAFE)).not.toThrow()
  })
  test('anything else is refused: an owner add, another file, another Safe, a wrong hash, a cancel posing as a setup', () => {
    expect(() => checkPrepared(as('setup', addOwnerTx(SAFE, FILE, 2n)), SAFE, FILE)).toThrow()
    expect(() => checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, getAddress(`0x${'12'.repeat(20)}`))).toThrow()
    expect(() => checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), getAddress(`0x${'34'.repeat(20)}`), FILE)).toThrow()
    expect(() => checkPrepared({ ...as('cancel', cancelRecoveryTx(2n)), safeTxHash: `0x${'00'.repeat(32)}` }, SAFE)).toThrow()
    expect(() => checkPrepared({ ...as('cancel', cancelRecoveryTx(2n)), action: 'setup' }, SAFE, FILE)).toThrow()
    // The same Safe address on another chain: refused.
    const tx = cancelRecoveryTx(2n)
    expect(() => checkPrepared({ ...as('cancel', tx), chainId: 143, safeTxHash: safeTxHashOf(SAFE, 143, tx) }, SAFE)).toThrow()
  })
})

describe('otto/mamoru#615: the guardians an approval adds, checked and named in the browser', () => {
  const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b')
  const SENTINEL = getAddress('0x0000000000000000000000000000000000000001')
  const evil = getAddress(`0x5a7e${'0e'.repeat(18)}`)
  const held = getAddress(`0x5a7e${'0a'.repeat(18)}`)
  /** As an operator that builds it, and says so, answers. */
  const setup = (add: Address[], leaves?: Address[], says: Partial<GuardianToSign> = {}): GuardianToSign => {
    const change = { module: RECOVERY_MODULE, enable: true, add, ...(leaves ? { from: { module: LONG, prev: SENTINEL, guardians: leaves } } : {}) }
    return { ...as('setup', guardianChangeTx(SAFE, change, 2n)), enables: true, module: RECOVERY_MODULE, guardians: add, ...(change.from ? { from: change.from } : {}), ...says }
  }

  test('one nobody asked for is refused, beside the file or in a move, and so is an answer that keeps it quiet', () => {
    for (const p of [setup([FILE, evil]), setup([evil]), setup([FILE, evil, held], [held]), setup([FILE, evil], undefined, { guardians: [FILE] }), setup([FILE, evil], [evil], { guardians: [FILE] }), setup([FILE, evil], [evil], { from: undefined })]) expect(() => checkPrepared(p, SAFE, FILE)).toThrow('could not confirm')
  })

  test('every one it adds is named, from the transaction itself: the file that was asked for, and the ones that come along from the module it leaves', () => {
    expect(checkPrepared(setup([FILE]), SAFE, FILE)).toEqual([{ address: FILE, asked: true }])
    expect(checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, FILE)).toEqual([{ address: FILE, asked: true }])
    // An invented one can only be here too, where the chain reverts all of it: it is shown, and as not asked for.
    expect(checkPrepared(setup([held, FILE], [held]), SAFE, FILE)).toEqual([{ address: held, asked: false }, { address: FILE, asked: true }])
    expect(checkPrepared(as('cancel', cancelRecoveryTx(2n)), SAFE)).toEqual([])
  })
})

describe('the Security panel sets up the recovery file in two parts (#512)', () => {
  test('prepare opens the picked file and checks the setup; the setup for another file is refused before the passkey', async () => {
    const { createRecoveryFile } = await import('../../src/web/lib/recovery-file.ts')
    const { prepareGuardianSetup } = await import('../../src/web/lib/guardian.ts')
    const file = await createRecoveryFile('blue-river-candle-42-agent', { n: 2 ** 10 })
    const other = getAddress(`0x${'12'.repeat(20)}`)
    const answer = (guardian: string) => async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url)
      const body = path.endsWith('/challenge')
        ? { nonce: 'nonce-0001-test', issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), guardian: file.address, message: '' }
        : as('setup', guardianSetupTx(SAFE, getAddress(guardian), 2n, { registry: baseRegistry }), getAddress(guardian))
      void init
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const real = globalThis.fetch
    try {
      globalThis.fetch = answer(file.address) as typeof fetch
      const ready = await prepareGuardianSetup('k', SAFE, JSON.parse(JSON.stringify(file.keystore)), 'blue-river-candle-42-agent')
      expect([ready.guardian, ready.adds]).toEqual([getAddress(file.address), [{ address: getAddress(file.address), asked: true }]])
      globalThis.fetch = answer(other) as typeof fetch
      await expect(prepareGuardianSetup('k', SAFE, file.keystore, 'blue-river-candle-42-agent')).rejects.toThrow('could not confirm')
      await expect(prepareGuardianSetup('k', SAFE, file.keystore, 'wrong-password-12345')).rejects.toThrow()
    } finally {
      globalThis.fetch = real
    }
  })
})
