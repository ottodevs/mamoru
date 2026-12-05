// otto/mamoru#564: the bundler's validation refusal names the account's own revert (FailedOpWithRevert's `inner`), so
// an AA23 reads `AA23 reverted: PolicyViolation(permissionId, policy)` in the log and in the error the engine journals.
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { encodeErrorResult, parseAbi, type Hex, type PublicClient } from 'viem'
import { entryPointV07Abi, smartSessionErrorsAbi } from '@mamoru/registry'
import { entryPointReason, innerError, shortHex, startLiveBundler } from '../src/bundler.ts'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { OpRecord } from '@mamoru/scenarios/driver/journal.ts'
import { carriedKey } from '../src/operator.ts'
import { StateStore } from '../src/state.ts'
import { spendDenialOf } from '../src/window-hold.ts'

// The refusal of op 0x287073d0 (5a7e0036, block 66519336 + 3): the EntryPoint's FailedOpWithRevert around Smart
// Sessions' PolicyViolation(permissionId, policy) with the account's session (its permissionId, from the signature of
// its mint of tokenId 6792366) and MamoruActionPolicyV3 (0xDD2E…6749). Encoded here: the bytes a node returns cannot be
// replayed without a valid session signature (with a dummy one SmartSession stops at AA24 before its policies).
const V3 = '0xDD2E387B748420C6501EC96Ec48F87cDEdf16749'
const PERMISSION_ID = '0x992ac0550fc1876b83f7aa1201c1e97d52bc41757e999c84b75511d8840b8adb' as Hex
const POLICY_VIOLATION = encodeErrorResult({ abi: smartSessionErrorsAbi, errorName: 'PolicyViolation', args: [PERMISSION_ID, V3] })
const RECORDED = encodeErrorResult({ abi: entryPointV07Abi, errorName: 'FailedOpWithRevert', args: [0n, 'AA23 reverted', POLICY_VIOLATION] })

describe('entryPointReason: the inner revert of an AA23 (otto/mamoru#564)', () => {
  test('the recorded refusal names PolicyViolation with its permission id and policy', () => {
    expect(POLICY_VIOLATION.slice(0, 10)).toBe('0x3b577361')
    expect(entryPointReason(RECORDED)).toBe(`AA23 reverted: PolicyViolation(${PERMISSION_ID}, ${V3})`)
  })

  test('FailedOp keeps its reason; FailedOpWithRevert with empty inner too', () => {
    expect(entryPointReason(encodeErrorResult({ abi: entryPointV07Abi, errorName: 'FailedOp', args: [0n, 'AA25 invalid account nonce'] }))).toBe('AA25 invalid account nonce')
    expect(entryPointReason(encodeErrorResult({ abi: entryPointV07Abi, errorName: 'FailedOpWithRevert', args: [0n, 'AA23 reverted', '0x'] }))).toBe('AA23 reverted')
    expect(entryPointReason(undefined)).toBeUndefined()
    expect(entryPointReason('0x')).toBeUndefined()
  })

  test('V4 limits and Solidity errors decode; unknown revert data is shown by its first bytes', () => {
    const cap = encodeErrorResult({ abi: parseAbi(['error Cap24hExceeded(uint256 spent, uint256 value)']), errorName: 'Cap24hExceeded', args: [5n, 7n] })
    expect(innerError(cap)).toBe('Cap24hExceeded(5, 7)')
    expect(innerError(encodeErrorResult({ abi: parseAbi(['error Error(string message)']), errorName: 'Error', args: ['nope'] }))).toBe('Error(nope)')
    expect(innerError('0xdeadbeef')).toBe('revert 0xdeadbeef')
    expect(innerError(`0xdeadbeef${'00'.repeat(100)}`)).toEndWith('…')
  })

  test('shortHex keeps the log readable through the redaction of long opaque words', () => {
    expect(shortHex(`AA23 reverted: PolicyViolation(${PERMISSION_ID}, ${V3})`)).toBe('AA23 reverted: PolicyViolation(0x992a…8adb, 0xDD2E…6749)')
  })
})

describe('the live bundler logs and returns the inner error of a refused validation', () => {
  const spies: { mockRestore(): void }[] = []
  afterEach(() => spies.splice(0).forEach((s) => s.mockRestore()))

  test('4 validations of the same op, each logged with PolicyViolation; the JSON-RPC error carries it in full', async () => {
    spies.push(spyOn(Bun, 'sleep').mockResolvedValue(undefined as never))
    const lines: string[] = []
    spies.push(spyOn(console, 'error').mockImplementation((...a: unknown[]) => void lines.push(a.join(' '))))
    let calls = 0
    const client = {
      call: async () => {
        calls++
        throw Object.assign(new Error('execution reverted'), { data: RECORDED })
      },
    } as unknown as PublicClient
    const relayer = { address: '0x000000000000000000000000000000000000dEaD' as const, send: async () => { throw new Error('never sent') } }
    const b = startLiveBundler(client, relayer as never, 8453)
    try {
      const op = {
        sender: '0x5a7e00000000000000000000000000000000003C', nonce: '0x0', callData: '0x', callGasLimit: '0x1', verificationGasLimit: '0x1',
        preVerificationGas: '0x1', maxFeePerGas: '0x1', maxPriorityFeePerGas: '0x1', signature: '0x',
      }
      const res = await fetch(b.url, { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendUserOperation', params: [op, '0x0000000071727De22E5E9d8BAf0edAc6f37da032'] }) })
      const body = (await res.json()) as { error?: { message: string } }
      expect(calls).toBe(4)
      expect(body.error?.message).toBe(`AA23 reverted: PolicyViolation(${PERMISSION_ID}, ${V3})`)
      const logged = lines.filter((l) => l.includes('validation'))
      expect(logged).toHaveLength(4)
      expect(logged.at(-1)).toContain('validation refused: AA23 reverted: PolicyViolation(0x992a…8adb, 0xDD2E…6749)')
    } finally {
      b.stop()
    }
  })
})

describe('spendDenialOf after the decode (otto/mamoru#564)', () => {
  const reason = `AA23 reverted: PolicyViolation(${PERMISSION_ID}, ${V3})`
  test('a minimum refusal the engine tagged is not a spending limit (no 6 h hold)', () => {
    expect(spendDenialOf(`PROVIDE_MINIMUMS_REFUSED block 66519339 tick -60982: takes 1/2, minimums 3/4: ${reason}`)).toBeNull()
  })
  test("any other refusal by the account's MamoruActionPolicy is not one either, as before the decode", () => {
    expect(spendDenialOf(`ACTION_POLICY_REFUSED refused by ${V3}: ${reason}`)).toBeNull()
  })
  test('review of #556: a refusal the engine could not classify (a spot read failed) is not one either', () => {
    expect(spendDenialOf(`VALIDATION_REFUSAL_UNCLASSIFIED refused by ${V3}; spot not read: 429: ${reason}`)).toBeNull()
  })
  test('an untagged PolicyViolation (a V3 session UniActionPolicy cap) still is', () => {
    expect(spendDenialOf(reason)).toBe('PolicyViolation')
  })
})

describe('review of #556 round 2: a carried re-quote pin survives the state file, and settling it is saved', () => {
  test('nonce, nonceKey and expiresAt come back as bigints; requotePending as saved', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mamoru-564-'))
    try {
      const op = { opId: 'op-1', storedId: 'eng-1-1-op-1-increase_liquidity', state: 'failed', nonceKey: 7n, nonce: (7n << 64n) | 108n, expiresAt: 2_000_000_000n, requotePending: true }
      const store = new StateStore(dir)
      store.state.accounts.a = { carried: [op] } as never
      store.save()
      const back = (new StateStore(dir).state.accounts.a as unknown as { carried: typeof op[] }).carried[0]!
      expect(typeof back.nonce).toBe('bigint')
      expect(back.nonce).toBe(op.nonce)
      expect(back.nonceKey).toBe(7n)
      expect(back.expiresAt).toBe(2_000_000_000n)
      expect(back.requotePending).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('settling a pin changes the carried key, so the operator saves it', () => {
    const op = { storedId: 's', state: 'failed', nonce: 1n, requotePending: true } as unknown as OpRecord
    const before = carriedKey([op])
    op.requotePending = false
    expect(carriedKey([op])).not.toBe(before)
  })
})
