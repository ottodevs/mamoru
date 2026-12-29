// otto/mamoru#615: the team's Safe, 2-of-2, at one address on Base, Ethereum and Monad: its address from the two signers, and
// the transaction that creates it on each network.
//
//   bun run team:safe <signer> <signer>                  dry run (default): reads the three networks, sends nothing
//   … --execute base --proof <sig> --proof <sig>         sends it on that one network, signed with MAMORU_TEAM_SAFE_DEPLOYER_KEY
//   --salt <n>                                           another Safe of the same two people (default 0)
//   --base-rpc | --ethereum-rpc | --monad-rpc <url>      another RPC (an anvil fork for a rehearsal); the chain id must match
//
// The signers are given with their EIP-55 checksum, and each signs the message the dry run prints with their own wallet before
// anything is sent: a Safe made for an address nobody holds would be counted as a way back and never be one. The three networks
// are read, and all of them must be able to have it, before it is sent on one. Whoever sends it gets no power over it: the
// address commits to the two owners and the threshold. The order of the signers does not matter. A signer with code on a network
// is refused (Mamoru takes only plain addresses as owners of a guardian). Once it is on the three networks, the line it prints
// goes in MAMORU_TEAM_SAFE of the operators and the app.
import { createPublicClient, createWalletClient, decodeFunctionResult, defineChain, formatEther, http, isAddressEqual, keccak256, size, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { baseRegistry, entry, ethereumRegistry, monadRegistry, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { COMPAT_HANDLER_141, COMPAT_HANDLER_141_CODEHASH, readTeamSafe, teamSafeConfig, type TeamSafe, type TeamSafeClient } from '@mamoru/account/team-safe'
import { parseArgs, proofMessage, unproven, type Args, type NetworkName } from './args.ts'

const KEY_ENV = 'MAMORU_TEAM_SAFE_DEPLOYER_KEY'
type Network = { name: NetworkName; registry: Registry; rpc: string }
const NETWORKS: Network[] = [
  { name: 'base', registry: baseRegistry, rpc: 'https://mainnet.base.org' },
  { name: 'ethereum', registry: ethereumRegistry, rpc: 'https://ethereum-rpc.publicnode.com' },
  { name: 'monad', registry: monadRegistry, rpc: 'https://rpc.monad.xyz' },
]

function fail(msg: string): never {
  console.error(`ABORT: ${msg}`)
  process.exit(1)
}

/** What the network has now: the Safe already, or nothing at its address and a factory that would put it there. */
async function look(n: Network, client: PublicClient, safe: TeamSafe): Promise<'there' | 'missing'> {
  const id = await client.getChainId()
  if (id !== n.registry.chainId) fail(`${n.name}: chain id ${id}, expected ${n.registry.chainId}`)
  const codeHash = async (a: Address) => keccak256((await client.getCode({ address: a })) ?? '0x')
  for (const name of ['SafeProxyFactory_141', 'SafeL2_141'] as const) {
    const pin = entry(name, n.registry)
    if ((await codeHash(pin.address)) !== pin.codeHash) fail(`${n.name}: ${name} is not the pinned code`)
  }
  if ((await codeHash(COMPAT_HANDLER_141)) !== COMPAT_HANDLER_141_CODEHASH) fail(`${n.name}: the fallback handler at ${COMPAT_HANDLER_141} is not the pinned code`)
  for (const o of safe.owners) if (size((await client.getCode({ address: o })) ?? '0x')) fail(`${n.name}: the signer ${o} is a contract there`)
  const now = await readTeamSafe(client as unknown as TeamSafeClient, safe, n.registry)
  if (now.kind === 'unread') fail(`${n.name}: could not be read: ${now.error}`)
  if (now.kind === 'other') fail(`${n.name}: what is at ${safe.address} is not the team's Safe: ${now.why}`)
  if (now.kind === 'ok') return 'there'
  // The factory itself says where it would put it.
  const { data } = await client.call({ to: safe.create.to, data: safe.create.data })
  const at = decodeFunctionResult({ abi: safeProxyFactoryAbi, functionName: 'createProxyWithNonce', data: data ?? '0x' })
  if (!isAddressEqual(at, safe.address)) fail(`${n.name}: the factory would create ${at}, not ${safe.address}`)
  return 'missing'
}

function deployer(): ReturnType<typeof privateKeyToAccount> {
  const raw = process.env[KEY_ENV]?.trim()
  if (!raw) return fail(`--execute needs ${KEY_ENV} in the environment`)
  try {
    return privateKeyToAccount((raw.startsWith('0x') ? raw : `0x${raw}`) as Hex)
  } catch {
    return fail(`${KEY_ENV} is not a private key`)
  }
}

async function send(n: Network, client: PublicClient, rpc: string, safe: TeamSafe, account: ReturnType<typeof privateKeyToAccount>): Promise<void> {
  const chain = defineChain({ id: n.registry.chainId, name: n.name, nativeCurrency: { name: 'native', symbol: 'native', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } })
  const hash = await createWalletClient({ account, chain, transport: http(rpc, { timeout: 120_000 }) }).sendTransaction(safe.create)
  const r = await client.waitForTransactionReceipt({ hash, timeout: 180_000 })
  console.log(`\nsent on ${n.name}: ${hash}: ${r.status}, block ${r.blockNumber}`)
  const now = await readTeamSafe(client as unknown as TeamSafeClient, safe, n.registry)
  if (r.status !== 'success' || now.kind !== 'ok') fail(`${n.name}: the Safe is not there as it should be (${now.kind === 'other' ? now.why : now.kind})`)
  console.log(`the Safe is there: 2 of 2, ${safe.owners.join(' and ')}, no module, no guard`)
}

async function main(): Promise<void> {
  let args: Args
  try {
    args = parseArgs(process.argv.slice(2))
  } catch (e) {
    return fail(`${(e as Error).message}\n  usage: bun run team:safe <signer> <signer> [--salt n] [--execute base|ethereum|monad --proof <sig> --proof <sig>]`)
  }
  const { safe, execute } = args
  console.log(`mode     ${execute ? `EXECUTE on ${execute}` : 'dry run: nothing is sent'}`)
  console.log(`owners   ${safe.owners.join('\n         ')}`)
  console.log(`salt     ${safe.saltNonce}`)
  console.log(`address  ${safe.address}   2 of 2, the same on the three networks`)
  const missing = await unproven(safe, args.proofs)
  const account = execute ? (missing.length ? fail(`no signature of the message below from ${missing.join(' nor ')}\n\n${proofMessage(safe)}`) : deployer()) : null
  // Every network first: one that could not have it stops the others too.
  const seen: { n: Network; client: PublicClient; rpc: string; state: 'there' | 'missing' }[] = []
  for (const n of NETWORKS) {
    const rpc = args.rpc[n.name] ?? n.rpc
    const client = createPublicClient({ transport: http(rpc, { timeout: 60_000 }) }) as PublicClient
    seen.push({ n, client, rpc, state: await look(n, client, safe) })
  }
  for (const { n, client, state } of seen) {
    console.log(`\n${n.name} (${n.registry.chainId}): ${state === 'there' ? 'the Safe is there already, nothing to do' : 'not there yet'}`)
    if (state === 'there') continue
    const [gas, gasPrice] = [await client.estimateGas({ account: '0x000000000000000000000000000000000000dEaD' as Address, ...safe.create }).catch(() => null), await client.getGasPrice()]
    console.log(`  to     ${safe.create.to}\n  value  0\n  data   ${safe.create.data}`)
    console.log(`  gas    ${gas === null ? 'not estimated' : `${gas}, about ${formatEther(gas * gasPrice)} of the network's coin now`}`)
  }
  const to = seen.find((s) => s.n.name === execute)
  if (to?.state === 'missing') await send(to.n, to.client, to.rpc, safe, account!)
  if (!execute) {
    if (missing.length) console.log(`\nBefore --execute, ${missing.length === 2 ? 'each of the two signs' : `${missing[0]} signs`} this message with their own wallet, for --proof:\n\n${proofMessage(safe)}`)
    if (seen.every((s) => s.state === 'there')) console.log(`\nMAMORU_TEAM_SAFE=${teamSafeConfig(safe)}`)
  }
}

main().catch((e) => fail((e as Error).message?.split('\n')[0] ?? String(e)))
