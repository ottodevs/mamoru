import { describe, expect, test } from 'bun:test'
import { getAddress, hexToString, type EIP1193Provider } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { BackupOwnerError, verifyBackupProof } from '@mamoru/account/backup-owner'
import { recoveryFileProof, walletProof } from '../../src/web/lib/backup-owner.ts'
import { createRecoveryFile } from '../../src/web/lib/recovery-file.ts'

// otto/mamoru#493: the browser's two ways to prove a backup, checked by the same verifier the plan requires.
const account = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const challenge = { account, nonce: 'bench-nonce-0001', issuedAt: new Date().toISOString() }

describe('backup proofs from the browser', () => {
  test('a new recovery file, opened with its password, signs this account’s challenge', async () => {
    const f = await createRecoveryFile('correct horse battery staple', { n: 2 ** 10 })
    const proof = await recoveryFileProof(f.keystore, 'correct horse battery staple', challenge)
    expect(proof).toMatchObject({ kind: 'recovery-file', address: f.address })
    expect(await verifyBackupProof(proof, challenge)).toEqual({ kind: 'recovery-file', address: f.address, verified: true })
    // The same proof does not pass for another account.
    const other = { ...challenge, account: getAddress('0x9a1c0ffee0000000000000000000000000000143') }
    expect(await verifyBackupProof(proof, other).catch((e: BackupOwnerError) => e.code)).toBe('WRONG_MESSAGE')
  })

  test('a wrong password signs nothing', async () => {
    const f = await createRecoveryFile('correct horse battery staple', { n: 2 ** 10 })
    await expect(recoveryFileProof(f.keystore, 'wrong horse battery', challenge)).rejects.toThrow()
  })

  test('the owner’s wallet: the address it signs with is the backup', async () => {
    const key = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
    const asked: string[] = []
    const provider = {
      request: async ({ method, params }: { method: string; params?: unknown[] }) => {
        asked.push(method)
        if (method === 'eth_requestAccounts') return [key.address.toLowerCase()]
        if (method === 'personal_sign') return key.signMessage({ message: hexToString(params![0] as `0x${string}`) })
        throw new Error(method)
      },
    } as unknown as EIP1193Provider
    const proof = await walletProof(provider, challenge)
    expect(asked).toEqual(['eth_requestAccounts', 'personal_sign'])
    expect(await verifyBackupProof(proof, challenge)).toEqual({ kind: 'wallet', address: key.address, verified: true })
  })
})
