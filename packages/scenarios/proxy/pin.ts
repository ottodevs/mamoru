// Takes the pin of a chain: its upstream's `finalized` block, on Monad 500 blocks under it (otto/mamoru#650). Pins are made here and nowhere else.
//   BASE_FORK_RPC_URL=<node> bun packages/scenarios/proxy/pin.ts BASE_FORK_RPC_URL      (one chain; name several variables for several)
// The pin replaces the one on disk, and the folders of the old pins (`<dir>/<chain>/<hash>`) are removed. It fails, and changes
// nothing, when the finalized block is the one already pinned. Without arguments it prints the pins on disk.
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, DEFAULT_UPSTREAM_CAP, pinFile, readPin, spendRequest, wholeFromEnv, writeAtomic, type Pin } from './fork-cache.ts'
import { upstreamCall } from './index.ts'

const MONAD_BELOW_FINALIZED = 500
const dir = cacheDir()
const names = process.argv.slice(2)
if (names.length === 0) {
  for (const c of readdirSync(dir).filter((d) => /^\d+$/.test(d))) console.log(c, JSON.stringify(readPin(dir, Number(c))))
} else {
  let failed = false
  for (const name of names) {
    const url = process.env[name]
    if (!url) throw new Error(`${name} is not set`)
    const call = upstreamCall(url, () => spendRequest(wholeFromEnv('FORK_UPSTREAM_CAP') ?? DEFAULT_UPSTREAM_CAP, 'pin.ts'))
    const [id, fin] = await call([
      { jsonrpc: '2.0', id: 0, method: 'eth_chainId', params: [] },
      { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['finalized', false] },
    ])
    let b = fin?.result as { number: string; hash: string; timestamp: string } | null | undefined
    if (!id?.result || !b) throw new Error(`${name}: the upstream did not give its chain id and its finalized block`)
    const chainId = Number(BigInt(id.result as string))
    if (chainId === 143) {
      // Monad's finalized block is two blocks old: a node a little behind does not have it yet, and does not have its state. Some hundreds under it.
      const [under] = await call([{ jsonrpc: '2.0', id: 0, method: 'eth_getBlockByNumber', params: [`0x${(Number(b.number) - MONAD_BELOW_FINALIZED).toString(16)}`, false] }])
      b = under?.result as typeof b
      if (!b) throw new Error(`${name}: the upstream has no block ${MONAD_BELOW_FINALIZED} under its finalized block`)
    }
    const old = readPin(dir, chainId)
    if (old && old.hash.toLowerCase() === b.hash.toLowerCase()) {
      console.error(`${name}: chain ${chainId}: the pin did not change (finalized block ${old.number} is already the pin)`)
      failed = true
      continue
    }
    const pin: Pin = { number: Number(b.number), hash: b.hash, timestamp: Number(b.timestamp), pinnedAt: Date.now() }
    // What is kept for a pin lives in a folder named by its hash: the folders of the old pins go, the new one is made, and pin.json is
    // written last, so a process still on the old pin writes in a folder of its own and cannot mix.
    const chainDir = join(dir, String(chainId))
    mkdirSync(chainDir, { recursive: true })
    for (const e of readdirSync(chainDir, { withFileTypes: true })) if (e.isDirectory()) rmSync(join(chainDir, e.name), { recursive: true, force: true })
    mkdirSync(join(chainDir, pin.hash.slice(2, 18).toLowerCase()))
    writeAtomic(pinFile(dir, chainId), JSON.stringify(pin, null, 1))
    console.log(`${name}: chain ${chainId}: pinned block ${pin.number}${old ? ` (was ${old.number}, its folder is removed)` : ''}`)
  }
  if (failed) process.exit(1)
}
