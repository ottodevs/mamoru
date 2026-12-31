// Takes a new pin for the chains of the named upstream variables and prints it (otto/mamoru#650). The pins are kept until
// somebody replaces them, which is this command:
//   BASE_FORK_RPC_URL=... L1_RPC_URL=... MONAD_RPC_URL=... bun packages/scenarios/proxy/pin.ts BASE_FORK_RPC_URL L1_RPC_URL MONAD_RPC_URL
// `--back <seconds>` takes a block that old instead of the head. The pin replaces the one on disk; what was kept for the old
// pin stays until the size limit needs the room. Without arguments it prints the pins on disk.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, ForkCache } from './fork-cache.ts'
import { upstreamCall } from './index.ts'

const args = process.argv.slice(2)
const backAt = args.indexOf('--back')
const back = backAt >= 0 ? Number(args.splice(backAt, 2)[1]) : 0
if (args.length === 0) {
  try {
    console.log(readFileSync(join(cacheDir(), 'pins.json'), 'utf8'))
  } catch {
    console.log('no pins')
  }
} else {
  for (const name of args) {
    const url = process.env[name]
    if (!url) throw new Error(`${name} is not set`)
    const cache = new ForkCache({ hint: name, call: upstreamCall(url), pinRefresh: true, pinBackSeconds: back })
    await cache.answer([{ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber' }])
    console.log(`${name}: chain ${cache.stats.chainId}, pinned block ${cache.stats.pin}`)
  }
}
