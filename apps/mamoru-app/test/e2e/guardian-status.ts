import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'

/** The fixture account's Safe as the operator reads it: one passkey (0), a wallet too (1), a recovery file too (2). */
export function guardianStatus(level: 0 | 1 | 2): GuardianStatusJson {
  const signer = '0x94a4f6affbd8975951142c3999aeab7ecee555c2'
  const owners = level ? ['0x70997970c51812dc3a010c7d01b50e0d17dc79c8', signer] : [signer]
  const file = level === 2
  return { state: 'deployed', chainId: 8453, safe: FIXTURE_ADDRESS.toLowerCase(), owners, threshold: '1', nonce: '7', moduleEnabled: file, guardians: file ? ['0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc'] : [], guardianThreshold: file ? '1' : '0', recoveryNonce: '0', request: null, methods: { signing: owners.length, recovery: file ? 1 : 0, ok: level > 0 }, guardiansIndependent: true }
}
