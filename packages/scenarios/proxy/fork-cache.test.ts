import { describe, expect, test } from 'bun:test'
import { appendFileSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ForkCache, type RpcCall } from './fork-cache.ts'

const ADDR = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const HEAD = 1_000

/** A fake node: block HEAD is the newest; every state read answers a value made from its params. Counts what it was asked. */
function fakeNode() {
  const asked: RpcCall[] = []
  const call = async (calls: RpcCall[]) => {
    asked.push(...calls)
    return calls.map((c) => {
      const id = c.id
      if (c.method === 'eth_chainId') return { jsonrpc: '2.0' as const, id, result: '0x2105' }
      if (c.method === 'eth_getBlockByNumber') {
        const n = c.params![0] === 'latest' ? HEAD : Number(c.params![0])
        return { jsonrpc: '2.0' as const, id, result: n > HEAD ? null : { number: `0x${n.toString(16)}`, hash: `0x${n.toString(16).padStart(64, '0')}`, timestamp: `0x${(5_000 + n).toString(16)}` } }
      }
      if (c.method === 'eth_getStorageAt') return { jsonrpc: '2.0' as const, id, result: `0x${String(c.params![2]).slice(2).padStart(64, '0')}` }
      if (c.method === 'eth_getTransactionReceipt') return { jsonrpc: '2.0' as const, id, result: null }
      if (c.method === 'eth_getLogs') return { jsonrpc: '2.0' as const, id, result: [] }
      return { jsonrpc: '2.0' as const, id, error: { code: -32000, message: 'nope' } }
    })
  }
  return { asked, call }
}
const make = (dir: string, node: ReturnType<typeof fakeNode>, extra: Partial<ConstructorParameters<typeof ForkCache>[0]> = {}) => new ForkCache({ dir, hint: 'BASE_FORK_RPC_URL', call: node.call, ...extra })
const rd = (m: string, p: unknown[], id = 1): RpcCall => ({ jsonrpc: '2.0', id, method: m, params: p })

describe('fork cache (otto/mamoru#650)', () => {
  test('latest is one pinned block, kept for the next process; a pinned read is asked once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const node = fakeNode()
    const a = make(dir, node)
    expect((await a.answer([rd('eth_blockNumber', [])]))[0]!.result).toBe('0x3e8')
    const first = await a.answer([rd('eth_getStorageAt', [ADDR, '0x0', 'latest'])])
    expect(first[0]!.result).toBe(`0x${'3e8'.padStart(64, '0')}`)
    const before = node.asked.length
    await a.answer([rd('eth_getStorageAt', [ADDR.toUpperCase().replace('0X', '0x'), '0x0', '0x3E8'], 7)])
    expect(node.asked.length).toBe(before) // same read, other spelling: from memory
    // a new process, the head has moved: the pin and the answer are the old ones, and nothing is asked
    const later = fakeNode()
    const b = make(dir, later)
    expect((await b.answer([rd('eth_blockNumber', [])]))[0]!.result).toBe('0x3e8')
    const again = await b.answer([rd('eth_getStorageAt', [ADDR, '0x0', '0x3e8'], 9)])
    expect(again[0]!.id).toBe(9)
    expect(again[0]!.result).toBe(`0x${'3e8'.padStart(64, '0')}`)
    expect(later.asked.map((c) => c.method)).toEqual(['eth_chainId']) // only the chain, once
    expect(b.stats.hits).toBeGreaterThan(0)
  })

  test('an error, a null and a read past the pin are never kept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const node = fakeNode()
    const c = make(dir, node)
    const h = '0x' + 'ab'.repeat(32)
    await c.answer([rd('eth_getTransactionReceipt', [h])])
    await c.answer([rd('eth_getTransactionReceipt', [h])])
    expect(node.asked.filter((x) => x.method === 'eth_getTransactionReceipt').length).toBe(2)
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', '0x9999'])])
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', '0x9999'])])
    expect(node.asked.filter((x) => x.method === 'eth_getStorageAt').length).toBe(2)
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', 'pending'])])
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', 'pending'])])
    expect(node.asked.filter((x) => x.method === 'eth_getStorageAt').length).toBe(4)
    await c.answer([rd('eth_unknownThing', [])])
    expect((await c.answer([rd('eth_unknownThing', [])]))[0]!.error).toBeDefined()
    expect(c.stats.passed.eth_unknownThing).toBe(2)
  })

  test('logs: a bounded range under the pin is kept (empty too), an open or later one is not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const node = fakeNode()
    const c = make(dir, node)
    const bounded = rd('eth_getLogs', [{ address: ADDR, fromBlock: '0x10', toBlock: '0x20' }])
    await c.answer([bounded])
    await c.answer([bounded])
    expect(node.asked.filter((x) => x.method === 'eth_getLogs').length).toBe(1)
    const later = rd('eth_getLogs', [{ address: ADDR, fromBlock: '0x10', toBlock: '0x7777' }])
    await c.answer([later])
    await c.answer([later])
    expect(node.asked.filter((x) => x.method === 'eth_getLogs').length).toBe(3)
  })

  test('a read by the hash of the pin is a read by its number, and what was kept by hash before is still served', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const node = fakeNode()
    const pinHash = `0x${'3e8'.padStart(64, '0')}`
    const c = make(dir, node)
    await c.answer([rd('eth_blockNumber', [])]) // takes the pin
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x5', { blockHash: pinHash }])])
    const asked = node.asked.find((x) => x.method === 'eth_getStorageAt')!
    expect(asked.params![2]).toBe('0x3e8') // asked by number
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x5', '0x3e8'])])
    expect(node.asked.filter((x) => x.method === 'eth_getStorageAt').length).toBe(1)
    // an entry kept by hash by an earlier version
    const legacy = JSON.stringify(['eth_getStorageAt', [ADDR, '0x6', { blockHash: pinHash }]])
    appendFileSync(join(dir, '8453', 'blocks', 'static.jsonl'), `${legacy}\t"0x${'ab'.padStart(64, '0')}"\n`)
    const later = fakeNode()
    const d = make(dir, later)
    const [r] = await d.answer([rd('eth_getStorageAt', [ADDR, '0x6', { blockHash: pinHash }])])
    expect(r!.result).toBe(`0x${'ab'.padStart(64, '0')}`)
    expect(later.asked.some((x) => x.method === 'eth_getStorageAt')).toBe(false)
  })

  test('anvil_* is answered here, never asked of the upstream', async () => {
    const node = fakeNode()
    const c = make(mkdtempSync(join(tmpdir(), 'fc-')), node)
    const [r] = await c.answer([rd('anvil_nodeInfo', [])])
    expect(r!.error?.code).toBe(-32601)
    expect(node.asked.some((x) => x.method === 'anvil_nodeInfo')).toBe(false)
  })

  test('offline: what is on disk is served, the rest is an error that names it, and nothing is asked', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const warm = make(dir, fakeNode())
    await warm.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
    const node = fakeNode()
    const off = make(dir, node, { offline: true })
    const [hit, miss] = await off.answer([rd('eth_getStorageAt', [ADDR, '0x1', '0x3e8']), rd('eth_getStorageAt', [ADDR, '0x2', '0x3e8'], 2)])
    expect(hit!.result).toBeDefined()
    expect(miss!.error?.message).toContain('upstream is switched off')
    expect(node.asked.length).toBe(0)
    expect(off.stats.offlineMisses).toBe(1)
  })

  test('the cap stops the process with a line that says why', async () => {
    const lines: string[] = []
    const node = fakeNode()
    const c = make(mkdtempSync(join(tmpdir(), 'fc-')), node, { cap: 3, onStop: (l) => void lines.push(l) })
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])]) // chain + head + this one
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x2', 'latest'])]).catch(() => undefined)
    expect(lines.join('\n')).toContain('FORK_UPSTREAM_CAP of 3')
  })

  test('newest: the head of this run, no pin file, nothing on disk but the chain hint', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const node = fakeNode()
    const c = make(dir, node, { newest: true })
    expect((await c.answer([rd('eth_blockNumber', [])]))[0]!.result).toBe('0x3e8')
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
    expect(node.asked.filter((x) => x.method === 'eth_getStorageAt').length).toBe(1) // the run's own memory
    expect(readdirSync(dir)).toEqual(['chains.json'])
    const offline = make(dir, fakeNode(), { newest: true, offline: true })
    await expect(offline.answer([rd('eth_blockNumber', [])])).rejects.toThrow('newest block')
  })

  test('nothing but chain data is on disk: no URL, no key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fc-'))
    const c = make(dir, fakeNode())
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
    for (const f of walk(dir)) expect(readFileSync(f, 'utf8')).not.toMatch(/https?:\/\//)
  })
})
