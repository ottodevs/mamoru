// Takes the pin of a chain: its upstream's `finalized` block (otto/mamoru#650). Pins are made here and nowhere else.
//   BASE_FORK_RPC_URL=<node> bun packages/scenarios/proxy/pin.ts BASE_FORK_RPC_URL      (one chain; name several variables for several)
// The pin replaces the one on disk, and what was kept for the old pin (`<dir>/<chain>/blocks`) is removed. It fails, and changes
// nothing, when the finalized block is the one already pinned. Without arguments it prints the pins on disk.
import { mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { cacheDir, pinFile, readPin, writeAtomic, type Pin } from './fork-cache.ts'
import { upstreamCall } from './index.ts'

const dir = cacheDir()
const names = process.argv.slice(2)
if (names.length === 0) {
  for (const c of readdirSync(dir).filter((d) => /^\d+$/.test(d))) console.log(c, JSON.stringify(readPin(dir, Number(c))))
} else {
  let failed = false
  for (const name of names) {
    const url = process.env[name]
    if (!url) throw new Error(`${name} is not set`)
    const call = upstreamCall(url)
    const [id, fin] = await call([
      { jsonrpc: '2.0', id: 0, method: 'eth_chainId', params: [] },
      { jsonrpc: '2.0', id: 1, method: 'eth_getBlockByNumber', params: ['finalized', false] },
    ])
    const b = fin?.result as { number: string; hash: string; timestamp: string } | null | undefined
    if (!id?.result || !b) throw new Error(`${name}: the upstream did not give its chain id and its finalized block`)
    const chainId = Number(BigInt(id.result as string))
    const old = readPin(dir, chainId)
    if (old && old.hash.toLowerCase() === b.hash.toLowerCase()) {
      console.error(`${name}: chain ${chainId}: the pin did not change (finalized block ${old.number} is already the pin)`)
      failed = true
      continue
    }
    const pin: Pin = { number: Number(b.number), hash: b.hash, timestamp: Number(b.timestamp), pinnedAt: Date.now() }
    rmSync(join(dir, String(chainId), 'blocks'), { recursive: true, force: true })
    mkdirSync(join(dir, String(chainId)), { recursive: true })
    writeAtomic(pinFile(dir, chainId), JSON.stringify(pin, null, 1))
    console.log(`${name}: chain ${chainId}: pinned block ${pin.number}${old ? ` (was ${old.number}, its files are removed)` : ''}`)
  }
  if (failed) process.exit(1)
}
