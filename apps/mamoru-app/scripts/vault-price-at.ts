// otto/mamoru#577: runs the vault price resolver (src/api/vault-price.ts) on one stored sample, read-only, and prints
// the block it finds, every source's reading and their agreement. Writes nothing: the repair pass of the deployed
// Worker is what stores the reference and prices the row.
//
//   BASE_RPC_URLS=<https urls, comma separated> bun apps/mamoru-app/scripts/vault-price-at.ts \
//     --vault vault:gtUSDCp --safe 0x… --t <unix s> --shares <raw> --value <raw usdc> [--flow kind:assets:shares:t:block]…
//
// The URLs are read from the environment, never from an argument, and never printed.
import { findSampleBlock, jsonRpcReader, morphoHistory, priceAt, vaultMeta } from '../src/api/vault-price.ts'
import { providerUrls } from '../src/api/accounts/other-chains.ts'
import type { VaultFlowWire } from '../src/api/income-ledger.ts'

const args = process.argv.slice(2)
const one = (name: string) => {
  const i = args.indexOf(`--${name}`)
  if (i < 0 || !args[i + 1]) throw new Error(`--${name} is required`)
  return args[i + 1]!
}
const chainId = 8453
const vault = one('vault')
const flows: VaultFlowWire[] = args
  .flatMap((a, i) => (a === '--flow' ? [args[i + 1]!] : []))
  .map((f, k) => {
    const [kind, assets, shares, t, block] = f.split(':')
    return { vault, kind: kind as 'deposit' | 'withdraw', assets: assets!, shares: shares!, t: Number(t), block: Number(block), logIndex: k, id: `cli:${k}` }
  })
const meta = vaultMeta(chainId, vault)
if (!meta) throw new Error(`${vault} is not a vault of chain ${chainId}`)
const chains = providerUrls(process.env.BASE_RPC_URLS).map((u) => jsonRpcReader(u, fetch, chainId))
if (!chains.length) throw new Error('BASE_RPC_URLS has no https URL')
const sample = { t: Number(one('t')), shares: BigInt(one('shares')), value: BigInt(one('value')) }

const found = await findSampleBlock(chains[0]!, meta.address, one('safe'), sample, flows)
console.log(JSON.stringify({ found }, null, 1))
if (found.block !== null) {
  const check = await priceAt(chains, chainId, meta, found.block, found.blockT, { value: sample.value, shares: sample.shares }, morphoHistory(fetch))
  console.log(JSON.stringify(check, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1))
}
