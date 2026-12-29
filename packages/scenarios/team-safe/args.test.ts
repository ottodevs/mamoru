import { describe, expect, test } from 'bun:test'
import { privateKeyToAccount } from 'viem/accounts'
import { grownTeamSafe, teamSafe } from '@mamoru/account/team-safe'
import { parseArgs, proofMessage, unproven } from './args.ts'

// otto/mamoru#615: what the script understands, and how a signer shows that they can sign.
const A = '0x5A7E000000000000000000000000000000000001'
const B = '0x5a7E000000000000000000000000000000000002'

describe('bun run team:safe', () => {
  test('one signer creates it and one more can join, or two create it; everything given is understood or refused', () => {
    for (const who of [[A], [A, B]]) expect(parseArgs(who)).toEqual({ safe: teamSafe(who), grown: null, second: null, proofs: [], rpc: {} })
    const sig = `0x${'ab'.repeat(65)}` as const
    const safe = teamSafe([A], 7n)
    expect(parseArgs(['--second', B, '--salt', '7', A, '--proof', sig, '--proof', sig, '--monad-rpc', 'http://127.0.0.1:1'])).toEqual({ safe, grown: grownTeamSafe(safe, B), second: B, proofs: [sig, sig], rpc: { monad: 'http://127.0.0.1:1' } })
    for (const [bad, why] of [
      [[], 'one signer or two'],
      [[A, B, '0x5A7e000000000000000000000000000000000003'], 'one signer or two'],
      [[A, A], 'the same address'],
      [[A, B, '--second', '0x5A7e000000000000000000000000000000000003'], 'two signers already'],
      [[A, '--second'], 'needs a value'],
      [[A, '--second', '--salt', '1'], 'needs a value'],
      [[A, '--second', B, '--second', B], 'once'],
      [[A, '--second', A], 'the same address'],
      [[A, '--execute', 'base'], 'unknown'],
      [[A, '--polygon-rpc', 'http://127.0.0.1:1'], 'unknown'],
      [[A, '--base-rpc', 'http://127.0.0.1:1', '--base-rpc', 'http://127.0.0.1:2'], 'repeated'],
      [[A, '--salt', '-1'], 'one number'],
      [[A, '--salt', '01'], 'one number'],
      [[A, '--salt', '1', '--salt', '1'], 'one number'],
      [[A, '--proof', '0x12'], '65-byte'],
      [[A.toLowerCase()], 'EIP-55'],
      [[A, '--second', B.toLowerCase()], 'EIP-55'],
    ] as const) expect(() => parseArgs(bad)).toThrow(why)
  })

  test('each signer shows that they can sign, for themselves, for this Safe and no other', async () => {
    const [one, two, three] = ['11', '22', '33'].map((b) => privateKeyToAccount(`0x${b.repeat(32)}`)) as [ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>, ReturnType<typeof privateKeyToAccount>]
    const safe = teamSafe([one.address])
    const both = [one.address, two.address]
    const by = (who: typeof one, of = safe, as = who) => who.signMessage({ message: proofMessage(of, as.address) })
    expect(await unproven(safe, both, [await by(two), await by(one)])).toEqual([])
    expect(await unproven(safe, both, [])).toEqual(both)
    // It is the same message before and after the second signer is known, so the first one signs once.
    expect(await unproven(grownTeamSafe(safe, two.address).safe, both, [await by(one), await by(one)])).toEqual([two.address])
    // Somebody else; one of them in the name of the other; another Safe of the same signer.
    for (const bad of [await by(three), await by(one, safe, two), await by(one, teamSafe([one.address], 1n)), `0x${'ff'.repeat(65)}` as const]) await expect(unproven(safe, both, [await by(one), bad])).rejects.toThrow('not a signature of this message')
  })
})
