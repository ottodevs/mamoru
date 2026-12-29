// otto/mamoru#615: the team's Safe, at one address on Base, Ethereum and Monad. It reads the three networks and prints the
// transactions and the configuration. It holds no key and sends nothing.
//
//   bun run team:safe <signer> <signer>                  created with two signers, both needed: the one for every account
//   bun run team:safe <signer>                           created by one signer: only for the accounts named in its trial
//   … --second <signer>                                  and the transaction that adds its second signer, both needed from then on
//   --proof <sig>                                        a signer's signature of the message printed, one for each
//   --salt <n>                                           another Safe of the same signers (default 0)
//   --base-rpc | --ethereum-rpc | --monad-rpc <url>      another RPC (an anvil fork for a rehearsal); the chain id must match
//
// A signer is given with their EIP-55 checksum, and one with code on a network is refused, delegated accounts included (Mamoru
// takes only plain addresses as owners of a guardian). The address commits to the signers it is created with and the salt, so it
// is kept as they change; and one created by one signer is never for production, whatever it is later (@mamoru/account/team-safe).
import { createPublicClient, http, type PublicClient } from 'viem'
import { baseRegistry, ethereumRegistry, monadRegistry } from '@mamoru/registry'
import { parseArgs, type Args, type NetworkName } from './args.ts'
import { Abort, report } from './run.ts'

const NETWORKS = [
  { name: 'base' as NetworkName, registry: baseRegistry, rpc: 'https://mainnet.base.org' },
  { name: 'ethereum' as NetworkName, registry: ethereumRegistry, rpc: 'https://ethereum-rpc.publicnode.com' },
  { name: 'monad' as NetworkName, registry: monadRegistry, rpc: 'https://rpc.monad.xyz' },
]

function fail(msg: string): never {
  console.error(`ABORT: ${msg}`)
  process.exit(1)
}

let args: Args
try {
  args = parseArgs(process.argv.slice(2))
} catch (e) {
  fail(`${(e as Error).message}\n  usage: bun run team:safe <signer> [<signer>] [--salt n] [--second <signer>] [--proof <sig>]…`)
}
const networks = NETWORKS.map((n) => ({ name: n.name, registry: n.registry, client: createPublicClient({ transport: http(args.rpc[n.name] ?? n.rpc, { timeout: 60_000 }) }) as PublicClient }))
console.log((await report(args, networks).catch((e: Error) => fail(e instanceof Abort ? e.message : (e.message?.split('\n')[0] ?? String(e))))).join('\n'))
