// otto/mamoru#615: what `bun run team:safe` is asked for, and what it asks of the two signers before it sends anything.
import { getAddress, isAddressEqual, recoverMessageAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { teamSafe, type TeamSafe } from '@mamoru/account/team-safe'

export const NETWORK_NAMES = ['base', 'ethereum', 'monad'] as const
export type NetworkName = (typeof NETWORK_NAMES)[number]
export type Args = { safe: TeamSafe; execute: NetworkName | null; proofs: Hex[]; rpc: Partial<Record<NetworkName, string>> }

/** The arguments, all of them understood or none: an extra signer or a misspelt flag stops here, never ignored. */
export function parseArgs(argv: readonly string[]): Args {
  const signers: string[] = []
  const proofs: Hex[] = []
  const rpc: Args['rpc'] = {}
  let salt: string | null = null
  let execute: NetworkName | null = null
  const network = (v: string) => NETWORK_NAMES.find((n) => n === v)
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) {
      signers.push(a)
      continue
    }
    const v = argv[++i]
    if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value`)
    const rpcOf = network(a.replace(/^--(.*)-rpc$/, '$1'))
    if (a === '--salt') {
      if (salt !== null || !/^[0-9]{1,30}$/.test(v)) throw new Error('--salt takes one number, once')
      salt = v
    } else if (a === '--execute') {
      if (execute || !network(v)) throw new Error(`--execute takes one network: ${NETWORK_NAMES.join(', ')}`)
      execute = network(v)!
    } else if (a === '--proof') {
      if (!/^0x[0-9a-fA-F]{130}$/.test(v)) throw new Error('--proof takes a 65-byte signature')
      proofs.push(v as Hex)
    } else if (rpcOf && !rpc[rpcOf]) rpc[rpcOf] = v
    else throw new Error(`unknown or repeated argument: ${a}`)
  }
  if (signers.length !== 2) throw new Error(`two signer addresses are needed, ${signers.length} given`)
  return { safe: teamSafe(signers, BigInt(salt ?? '0')), execute, proofs, rpc }
}

/** What each signer signs with their own wallet (a plain message, no transaction): it says which Safe, so it is good for no other. */
export const proofMessage = (safe: TeamSafe): string =>
  `I am one of the two signers of the Mamoru team's Safe ${safe.address} and I can sign with this wallet.\n\nSigners: ${safe.owners.join(', ')}\nSalt: ${safe.saltNonce}`

/** The owners with no signature of theirs among `proofs`: a Safe is made only for two people who have shown that they can sign. */
export async function unproven(safe: TeamSafe, proofs: readonly Hex[]): Promise<Address[]> {
  const message = proofMessage(safe)
  const by = await Promise.all(proofs.map((signature) => recoverMessageAddress({ message, signature }).catch(() => null)))
  return safe.owners.filter((o) => !by.some((a) => a && isAddressEqual(getAddress(a), o)))
}
