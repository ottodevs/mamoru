import { describe, expect, test } from 'bun:test'
import { privateKeyToAccount } from 'viem/accounts'
import { teamSafe } from '@mamoru/account/team-safe'
import { parseArgs, proofMessage, unproven } from './args.ts'

// otto/mamoru#615: what the script understands, and whom it makes the team's Safe for.
const A = '0x5A7E000000000000000000000000000000000001'
const B = '0x5a7E000000000000000000000000000000000002'

describe('bun run team:safe', () => {
  test('a dry run unless one network is named; everything given is understood or refused', () => {
    expect(parseArgs([A, B])).toEqual({ safe: teamSafe([A, B]), execute: null, proofs: [], rpc: {} })
    const sig = `0x${'ab'.repeat(65)}`
    expect(parseArgs([A, '--salt', '7', B, '--execute', 'monad', '--proof', sig, '--proof', sig, '--monad-rpc', 'http://127.0.0.1:1'])).toMatchObject({ safe: teamSafe([A, B], 7n), execute: 'monad', proofs: [sig, sig], rpc: { monad: 'http://127.0.0.1:1' } })
    for (const [bad, why] of [
      [[A], '1 given'],
      [[A, B, A], '3 given'],
      [[A, B, '--execute'], 'needs a value'],
      [[A, B, '--execute', '--salt', '1'], 'needs a value'],
      [[A, B, '--execute', 'all'], 'one network'],
      [[A, B, '--execute', 'base', '--execute', 'monad'], 'one network'],
      [[A, B, '--exceute', 'base'], 'unknown'],
      [[A, B, '--polygon-rpc', 'http://127.0.0.1:1'], 'unknown'],
      [[A, B, '--salt', '-1'], 'one number'],
      [[A, B, '--proof', '0x12'], '65-byte'],
      [[A.toLowerCase(), B], 'EIP-55'],
    ] as const) expect(() => parseArgs(bad)).toThrow(why)
  })

  test('each of the two shows that they can sign, for this Safe and no other', async () => {
    const [one, two, three] = ['11', '22', '33'].map((b) => privateKeyToAccount(`0x${b.repeat(32)}`))
    const safe = teamSafe([one!.address, two!.address])
    const by = (who: typeof one, of = safe) => who!.signMessage({ message: proofMessage(of) })
    expect(await unproven(safe, [await by(two), await by(one)])).toEqual([])
    expect(await unproven(safe, [])).toEqual(safe.owners)
    expect(await unproven(safe, [await by(one), await by(one), await by(three)])).toEqual([two!.address])
    // For the same two people with another salt: another Safe.
    expect(await unproven(safe, [await by(one, teamSafe([one!.address, two!.address], 1n)), await by(two)])).toEqual([one!.address])
  })
})
