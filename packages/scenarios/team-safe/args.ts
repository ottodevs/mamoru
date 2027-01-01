// otto/mamoru#615: what `bun run team:safe` is asked for, and what each signer signs to show that they hold their key.
import { getAddress, isAddressEqual, recoverMessageAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { grownTeamSafe, teamSafe, type TeamSafe } from '@mamoru/account/team-safe'

export const NETWORK_NAMES = ['base', 'ethereum', 'monad'] as const
export type NetworkName = (typeof NETWORK_NAMES)[number]
/** `safe`: as it is created, by one signer or by two. `grown`: one created by one signer with its second one, when that one is named. */
export type Args = { safe: TeamSafe; grown: ReturnType<typeof grownTeamSafe> | null; second: Address | null; proofs: Hex[]; rpc: Partial<Record<NetworkName, string>> }

/** The arguments, all of them understood or none: an extra signer or a misspelt flag stops here, never ignored. */
export function parseArgs(argv: readonly string[]): Args {
  const signers: string[] = []
  const proofs: Hex[] = []
  const rpc: Args['rpc'] = {}
  let salt: string | null = null
  let second: string | null = null
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) {
      signers.push(a)
      continue
    }
    const v = argv[++i]
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
    const rpcOf = NETWORK_NAMES.find((n) => a === `--${n}-rpc`)
    if (a === '--salt') {
      if (salt !== null || !/^(0|[1-9][0-9]{0,29})$/.test(v)) throw new Error('--salt takes one number, once')
      salt = v
    } else if (a === '--second') {
      if (second !== null) throw new Error('--second takes one signer, once')
      second = v
    } else if (a === '--proof') {
      if (!/^0x[0-9a-fA-F]{130}$/.test(v)) throw new Error('--proof takes a 65-byte signature')
      proofs.push(v as Hex)
    } else if (rpcOf && !rpc[rpcOf]) rpc[rpcOf] = v
    else throw new Error(`unknown or repeated argument: ${a}`)
  }
  const safe = teamSafe(signers, BigInt(salt ?? '0'))
  return { safe, grown: second === null ? null : grownTeamSafe(safe, second), second: second as Address | null, proofs, rpc }
}

/** What a signer signs with their own wallet (a plain message, no transaction): it says which Safe and who, so it is good for no other. */
export const proofMessage = (safe: Pick<TeamSafe, 'address'>, who: Address): string => `I am a signer of the Mamoru team's Safe ${safe.address} and I can sign with this wallet: ${who}`

/** Those of `who` with no signature of theirs among `proofs`. A signature that is of none of them is an error: it was meant for something else. */
export async function unproven(safe: Pick<TeamSafe, 'address'>, who: readonly Address[], proofs: readonly Hex[]): Promise<Address[]> {
  const shown = new Set<Address>()
  for (const signature of proofs) {
    const by = await Promise.all(who.map((w) => recoverMessageAddress({ message: proofMessage(safe, w), signature }).then((a) => isAddressEqual(getAddress(a), w), () => false)))
    const at = by.indexOf(true)
    if (at < 0) throw new Error('a --proof is not a signature of this message by one of the signers')
    shown.add(who[at]!)
  }
  return who.filter((w) => !shown.has(w))
}
