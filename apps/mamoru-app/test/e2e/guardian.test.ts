import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianSetupTx } from '@mamoru/account/guardian'
import { baseRegistry } from '@mamoru/registry'
import { checkPrepared, type GuardianToSign } from '../../src/web/lib/guardian.ts'

// otto/mamoru#512: the browser checks a guardian prepare again before the passkey is asked.
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const FILE = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
const as = (action: 'setup' | 'cancel', tx: ReturnType<typeof cancelRecoveryTx>): GuardianToSign => ({
  prepareId: 'p',
  action,
  safe: SAFE,
  chainId: 8453,
  safeTxHash: safeTxHashOf(SAFE, 8453, tx),
  tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
  expiresAt: 'x',
})

describe('guardian prepare, checked in the browser', () => {
  test('exactly the setup for this file, or exactly the cancel, on this Safe', () => {
    expect(() => checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, FILE)).not.toThrow()
    expect(() => checkPrepared(as('cancel', cancelRecoveryTx(2n, baseRegistry)), SAFE)).not.toThrow()
  })
  test('anything else is refused: an owner add, another file, another Safe, a wrong hash, a cancel posing as a setup', () => {
    expect(() => checkPrepared(as('setup', addOwnerTx(SAFE, FILE, 2n)), SAFE, FILE)).toThrow()
    expect(() => checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, getAddress(`0x${'12'.repeat(20)}`))).toThrow()
    expect(() => checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), getAddress(`0x${'34'.repeat(20)}`), FILE)).toThrow()
    expect(() => checkPrepared({ ...as('cancel', cancelRecoveryTx(2n, baseRegistry)), safeTxHash: `0x${'00'.repeat(32)}` }, SAFE)).toThrow()
    expect(() => checkPrepared({ ...as('cancel', cancelRecoveryTx(2n, baseRegistry)), action: 'setup' }, SAFE, FILE)).toThrow()
    // The same Safe address on another chain: refused.
    const tx = cancelRecoveryTx(2n, baseRegistry)
    expect(() => checkPrepared({ ...as('cancel', tx), chainId: 143, safeTxHash: safeTxHashOf(SAFE, 143, tx) }, SAFE)).toThrow()
  })
})
