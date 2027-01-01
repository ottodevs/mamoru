import { describe, expect, test } from 'bun:test'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ForkCache, offlineRefusal, outgoing, spendRequest, wholeFromEnv, type ForkCacheOptions, type RpcAnswer, type RpcCall } from './fork-cache.ts'
import { scrub, upstreamCall } from './index.ts'

const ADDR = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const HEAD = 1_000
const hashOf = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
const rd = (m: string, p: unknown[], id: unknown = 1): RpcCall => ({ jsonrpc: '2.0', id, method: m, params: p })
const R_OK = `0x${'a'.repeat(64)}` // a receipt in block 0x10
const R_LATE = `0x${'b'.repeat(64)}` // a receipt in block 0x7777, above the pin

/** A fake node: block HEAD is the finalized and the newest; every state read answers a value made from its params. It counts what it was asked. */
function fakeNode(opts: { reverse?: boolean; noPinBlock?: boolean } = {}) {
  const asked: RpcCall[] = []
  const deadlines: (number | undefined)[] = []
  const one = (c: RpcCall): RpcAnswer => {
    const id = c.id
    const ok = (result: unknown): RpcAnswer => ({ jsonrpc: '2.0', id, result })
    const p = c.params ?? []
    switch (c.method) {
      case 'eth_chainId':
        return ok('0x2105')
      case 'eth_getBlockByNumber': {
        const n = p[0] === 'latest' || p[0] === 'finalized' ? HEAD : Number(p[0])
        return ok(n > HEAD || (opts.noPinBlock && p[0] !== 'latest' && p[0] !== 'finalized') ? null : { number: `0x${n.toString(16)}`, hash: hashOf(n), timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` })
      }
      case 'eth_getStorageAt':
        return ok(`0x${String(p[2]).slice(2).padStart(64, '0')}`)
      case 'eth_getTransactionReceipt':
        return ok(p[0] === R_OK ? { blockNumber: '0x10' } : p[0] === R_LATE ? { blockNumber: '0x7777' } : null)
      case 'eth_getLogs':
        return ok((p[0] as { address?: string }).address === ADDR ? [] : [{ data: '0x01' }])
      case 'eth_getCode':
        return ok(String(p[0]).endsWith('c0de') && Number(p[1]) >= 0x100 ? '0x6080' : '0x')
      default:
        return { jsonrpc: '2.0', id, error: { code: -32000, message: 'nope' } }
    }
  }
  const call = async (calls: RpcCall[], deadline?: number) => {
    asked.push(...calls)
    deadlines.push(deadline)
    const out = calls.map(one)
    return opts.reverse ? out.reverse() : out
  }
  return { asked, deadlines, call }
}

/** A folder with the pin of chain 8453 on block HEAD, taken an hour ago. */
function pinned(extra: Partial<{ ageDays: number; hash: string }> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'fc-'))
  mkdirSync(join(dir, '8453', (extra.hash ?? hashOf(HEAD)).slice(2, 18)), { recursive: true })
  const timestamp = Math.floor(Date.now() / 1000) - Math.floor((extra.ageDays ?? 0) * 86_400)
  writeFileSync(join(dir, '8453', 'pin.json'), JSON.stringify({ number: HEAD, hash: extra.hash ?? hashOf(HEAD), timestamp, pinnedAt: Date.now() - 3_600_000 }))
  return dir
}
const folder = (dir: string) => join(dir, '8453', hashOf(HEAD).slice(2, 18))
const shardFile = (dir: string, name: string) => join(folder(dir), `${name}.jsonl`)
function make(dir: string, node: ReturnType<typeof fakeNode>, extra: Partial<ForkCacheOptions> = {}) {
  const stops: string[] = []
  const c = new ForkCache({ dir, label: 't', expectChainId: 8453, call: node.call, onStop: (l) => void stops.push(l), ...extra })
  return Object.assign(c, { stops })
}
const asked = (n: ReturnType<typeof fakeNode>, m: string) => n.asked.filter((x) => x.method === m).length

describe('fork cache (otto/mamoru#650)', () => {
  test('the pin is latest; a read pinned to a block is asked once, in any spelling, and a later process asks only for the chain and the pin hash', async () => {
    const dir = pinned()
    const node = fakeNode()
    const a = make(dir, node)
    expect((await a.answer([rd('eth_blockNumber', [])]))[0]!.result).toBe('0x3e8')
    expect((await a.answer([rd('eth_getStorageAt', [ADDR, '0x0', 'latest'])]))[0]!.result).toBe(`0x${'3e8'.padStart(64, '0')}`)
    await a.answer([rd('eth_getStorageAt', [ADDR.toUpperCase().replace('0X', '0x'), '0x0', '0x3E8'], 7)])
    expect(asked(node, 'eth_getStorageAt')).toBe(1)
    const later = fakeNode()
    const b = make(dir, later)
    const [r] = await b.answer([rd('eth_getStorageAt', [ADDR, '0x0', null], 9)]) // a null block is the pin
    expect([r!.id, r!.result]).toEqual([9, `0x${'3e8'.padStart(64, '0')}`])
    expect(later.asked.map((c) => c.method)).toEqual(['eth_chainId', 'eth_getBlockByNumber']) // the chain and the pin's hash
  })

  test('no pin for the chain: the newest block, nothing on disk, one line; a suite that asks for the newest block is the same', async () => {
    for (const newest of [false, true]) {
      const dir = mkdtempSync(join(tmpdir(), 'fc-'))
      const node = fakeNode()
      const c = make(dir, node, { newest })
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
      expect(asked(node, 'eth_getStorageAt')).toBe(1) // this run's memory
      expect(node.asked.some((x) => x.method === 'eth_getBlockByNumber' && x.params![0] === 'latest')).toBe(true)
      expect(readdirSync(dir)).toEqual([])
    }
  })

  test('an error, a null, a block above the pin are not kept; a tag that moves is refused; 0x is not a block', async () => {
    const dir = pinned()
    const node = fakeNode()
    const c = make(dir, node)
    for (const block of ['0x9999', '0x']) {
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', block])])
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', block])])
    }
    expect(asked(node, 'eth_getStorageAt')).toBe(4)
    expect(node.asked.at(-1)!.params![2]).toBe('0x') // not rewritten to the pin
    const [pend] = await c.answer([rd('eth_getStorageAt', [ADDR, '0x0', 'pending'])])
    expect(pend!.error?.code).toBe(-32602)
    const [est] = await c.answer([rd('eth_estimateGas', [{ to: ADDR }, null])])
    expect(est!.error).toBeDefined() // asked, the node has none
    expect(node.asked.at(-1)!.params![1]).toBe('0x3e8') // and at the pin, not at the head
    await c.answer([rd('eth_unknownThing', [])])
    expect(c.stats.passed.eth_unknownThing).toBe(1)
  })

  test('logs: an empty list is kept for this run only; one with a log is kept on disk', async () => {
    const dir = pinned()
    const node = fakeNode()
    const c = make(dir, node)
    const empty = rd('eth_getLogs', [{ address: ADDR, fromBlock: '0x10', toBlock: '0x20' }])
    const full = rd('eth_getLogs', [{ address: '0x00000000000000000000000000000000000000aa', fromBlock: '0x10', toBlock: '0x20' }])
    await c.answer([empty, full])
    await c.answer([empty, full])
    expect(asked(node, 'eth_getLogs')).toBe(2)
    const next = fakeNode()
    const d = make(dir, next)
    await d.answer([empty, full])
    expect(asked(next, 'eth_getLogs')).toBe(1) // the empty one again, the full one from disk
    appendFileSync(shardFile(dir, '32'), `${JSON.stringify(['eth_getLogs', [{ address: '0x00000000000000000000000000000000000000bb', fromBlock: '0x10', toBlock: '0x20' }]])}\t[]\n`) // one an older version left
    const old = fakeNode()
    await make(dir, old).answer([rd('eth_getLogs', [{ address: '0x00000000000000000000000000000000000000bb', fromBlock: '0x10', toBlock: '0x20' }])])
    expect(asked(old, 'eth_getLogs')).toBe(1)
  })

  test('a batch: each call gets the answer of ITS call, in any order the node answers', async () => {
    const dir = pinned()
    const node = fakeNode({ reverse: true })
    const c = make(dir, node)
    const out = await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', '0x1'], 'a'), rd('eth_getStorageAt', [ADDR, '0x2', '0x2'], 'b'), rd('eth_getStorageAt', [ADDR, '0x3', '0x3'], 'c')])
    expect(out.map((r) => [r.id, r.result])).toEqual([['a', `0x${'1'.padStart(64, '0')}`], ['b', `0x${'2'.padStart(64, '0')}`], ['c', `0x${'3'.padStart(64, '0')}`]])
    const again = await make(dir, fakeNode()).answer([rd('eth_getStorageAt', [ADDR, '0x2', '0x2'], 'z')])
    expect(again[0]!.result).toBe(`0x${'2'.padStart(64, '0')}`)
  })

  test('upstreamCall: three calls, two of them rate limited the first time, each answer comes back with the id of its call and the upstream is not named', async () => {
    let round = 0
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as RpcCall | RpcCall[]
        const calls = Array.isArray(body) ? body : [body]
        round++
        const res: RpcAnswer[] = calls.map((c): RpcAnswer => {
          const wanted = Number(c.params![0])
          if (round === 1 && wanted !== 1) return { jsonrpc: '2.0', id: c.id, error: { code: -32005, message: `rate limit exceeded on ${server.url.host}` } }
          return { jsonrpc: '2.0', id: c.id, result: `value-${wanted}` }
        })
        return Response.json(Array.isArray(body) ? res : res[0])
      },
    })
    try {
      const out = await upstreamCall(`http://${server.url.host}/secret-key-1234`)([rd('x', [0], 'a'), rd('x', [1], 'b'), rd('x', [2], 'c')])
      expect(out.map((r) => [r.id, r.result])).toEqual([['a', 'value-0'], ['b', 'value-1'], ['c', 'value-2']])
      // -32005 whose text names no rate is an answer, not a reason to ask again
      round = 5
      const big = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: 0, error: { code: -32005, message: 'query returned more than 10000 results http://x.example/key' } }) })
      const [r] = await upstreamCall(`http://${big.url.host}/k`)([rd('x', [0])])
      expect(r!.error?.message).not.toContain('x.example')
      big.stop(true)
    } finally {
      server.stop(true)
    }
    expect(scrub('failed at https://node.example/v2/abcdef123456 for abcdef123456', 'https://node.example/v2/abcdef123456')).not.toMatch(/node\.example|abcdef/)
  })

  test('a torn line: the next append starts a new line, the torn key is asked again, the others are served', async () => {
    const dir = pinned()
    const c = make(dir, fakeNode())
    await c.answer([rd('eth_blockNumber', [])])
    const file = shardFile(dir, '1000')
    const good = JSON.stringify(['eth_getStorageAt', [ADDR, '0x9', '0x3e8']])
    writeFileSync(file, `${good}\t"0x09"\n${JSON.stringify(['eth_getStorageAt', [ADDR, '0xa', '0x3e8']])}\t"0x0`) // crash in the middle
    const node = fakeNode()
    const d = make(dir, node)
    const out = await d.answer([rd('eth_getStorageAt', [ADDR, '0xb', '0x3e8'], 1), rd('eth_getStorageAt', [ADDR, '0x9', '0x3e8'], 2)])
    expect(out[1]!.result).toBe('0x09')
    expect(readFileSync(file, 'utf8')).toContain('"0x0\n["') // the new line starts on a line of its own
    const e = fakeNode()
    const out2 = await make(dir, e).answer([rd('eth_getStorageAt', [ADDR, '0xb', '0x3e8']), rd('eth_getStorageAt', [ADDR, '0xa', '0x3e8'])])
    expect(out2[0]!.result).toBe(`0x${'3e8'.padStart(64, '0')}`)
    expect(asked(e, 'eth_getStorageAt')).toBe(1) // 0xa: the torn one, asked again
    // a line whose value does not parse (two joined) is not served either
    appendFileSync(file, `${JSON.stringify(['eth_getStorageAt', [ADDR, '0xc', '0x3e8']])}\t"0x0${JSON.stringify(['eth_getStorageAt', [ADDR, '0xd', '0x3e8']])}\t"0x0d"\n`)
    const f = fakeNode()
    await make(dir, f).answer([rd('eth_getStorageAt', [ADDR, '0xc', '0x3e8'])])
    expect(asked(f, 'eth_getStorageAt')).toBe(1)
  })

  test('offsets are bytes, and a file that got shorter is read again from 0', async () => {
    const dir = pinned()
    const c = make(dir, fakeNode())
    await c.answer([rd('eth_blockNumber', [])])
    const file = shardFile(dir, '1000')
    const line = (n: number, v: string) => `${JSON.stringify(['eth_getStorageAt', [ADDR, `0x${n}`, '0x3e8']])}\t${JSON.stringify(v)}\n`
    writeFileSync(file, line(1, 'é€ü'))
    const node = fakeNode()
    const d = make(dir, node)
    expect((await d.answer([rd('eth_getStorageAt', [ADDR, '0x1', '0x3e8'])]))[0]!.result).toBe('é€ü')
    appendFileSync(file, line(2, '0x02'))
    expect((await d.answer([rd('eth_getStorageAt', [ADDR, '0x2', '0x3e8'])]))[0]!.result).toBe('0x02')
    truncateSync(file, 0)
    writeFileSync(file, line(3, '0x03'))
    expect((await d.answer([rd('eth_getStorageAt', [ADDR, '0x3', '0x3e8'])]))[0]!.result).toBe('0x03')
    expect(asked(node, 'eth_getStorageAt')).toBe(0)
  })

  test('offline: what is on disk is served; the first read that is not stops with a line and the count; so does no chain, no pin, a newest suite', async () => {
    const dir = pinned()
    const warm = make(dir, fakeNode())
    await warm.answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
    const node = fakeNode()
    const off = make(dir, node, { offline: true })
    expect((await off.answer([rd('eth_getStorageAt', [ADDR, '0x1', '0x3e8'])]))[0]!.result).toBeDefined()
    await expect(off.answer([rd('eth_getStorageAt', [ADDR, '0x2', '0x3e8'])])).rejects.toThrow('not on disk')
    expect(off.stops[0]).toContain('eth_getStorageAt')
    expect(off.stats.offlineMisses).toBe(1)
    expect(node.asked.length).toBe(0)
    await expect(make(dir, node, { offline: true, expectChainId: undefined }).answer([rd('eth_blockNumber', [])])).rejects.toThrow('which chain')
    await expect(make(mkdtempSync(join(tmpdir(), 'fc-')), node, { offline: true }).answer([rd('eth_blockNumber', [])])).rejects.toThrow('no pin')
    expect(offlineRefusal(true, true)).toContain('newest')
    expect(offlineRefusal(false, true)).toBeUndefined()
  })

  test('the chain the suite expects is the upstream\'s', async () => {
    await expect(make(pinned(), fakeNode(), { expectChainId: 1 }).answer([rd('eth_blockNumber', [])])).rejects.toThrow('not chain 1')
  })

  test('a pin the chain does not have stops the run; so does a block that says another hash for its number; an old pin warns and then stops', async () => {
    const bad = make(pinned({ hash: `0x${'ab'.repeat(32)}` }), fakeNode())
    await expect(bad.answer([rd('eth_blockNumber', [])])).rejects.toThrow('not on the chain')
    const dir = pinned()
    const c = make(dir, fakeNode())
    await c.answer([rd('eth_blockNumber', [])])
    const lie = fakeNode()
    const orig = lie.call
    lie.call = async (calls) => (await orig(calls)).map((a, i) => (calls[i]!.method === 'eth_getBlockByNumber' && calls[i]!.params![0] === '0x3e8' ? { ...a, result: { number: '0x3e8', hash: `0x${'cd'.repeat(32)}` } } : a))
    const d = make(dir, lie)
    await expect(d.answer([rd('eth_getBlockByNumber', ['0x3e8', false])])).rejects.toThrow() // at its start (the hash compare) or as an answer
    await expect(make(pinned({ ageDays: 15 }), fakeNode()).answer([rd('eth_blockNumber', [])])).rejects.toThrow('days old')
    await expect(make(pinned({ ageDays: 15 }), fakeNode(), { pinMaxDays: 0 }).answer([rd('eth_blockNumber', [])])).resolves.toBeDefined()
  })

  test('by hash: a receipt is kept only with a block number not above the pin; a block by hash is read by number once its number is known', async () => {
    const dir = pinned()
    const node = fakeNode()
    const c = make(dir, node)
    for (const h of [R_OK, R_LATE, R_OK, R_LATE]) await c.answer([rd('eth_getTransactionReceipt', [h])])
    expect(asked(node, 'eth_getTransactionReceipt')).toBe(3) // R_OK once
    await c.answer([rd('eth_getBlockByNumber', ['0x20', false])]) // its hash is learnt from this
    await c.answer([rd('eth_getStorageAt', [ADDR, '0x7', { blockHash: hashOf(0x20) }])])
    expect(node.asked.at(-1)!.params![2]).toBe('0x20')
  })

  test('0x for an address this run saw with code stops the run (exit 90), from the upstream and from the disk', async () => {
    const dir = pinned()
    const c = make(dir, fakeNode())
    const proxy = '0x000000000000000000000000000000000000c0de'
    expect((await c.answer([rd('eth_getCode', [proxy, '0x200'])]))[0]!.result).toBe('0x6080')
    expect((await c.answer([rd('eth_getCode', [proxy, '0x10'])]))[0]!.result).toBe('0x') // before it was deployed: fine
    expect(c.stats.suspect).toBe(0)
    const d = make(dir, fakeNode())
    await d.answer([rd('eth_getCode', [proxy, '0x200'])])
    d['codeAt'].set(proxy, 0x20) // seen with code at 0x20 ...
    await expect(d.answer([rd('eth_getCode', [proxy, '0x30'])])).rejects.toThrow('SUSPECT') // ... and 0x at 0x30 (the fake says 0x below 0x100)
    expect(d.stats.suspect).toBe(1)
    // the same from the disk: a 0x that an earlier version kept
    appendFileSync(shardFile(dir, '48'), `\n${JSON.stringify(['eth_getCode', [proxy, '0x30']])}\t"0x"\n`)
    const e = make(dir, fakeNode())
    await e.answer([rd('eth_getCode', [proxy, '0x200'])])
    e['codeAt'].set(proxy, 0x20)
    await expect(e.answer([rd('eth_getCode', [proxy, '0x30'])])).rejects.toThrow('SUSPECT')
  })

  test('a compare of the pin that fails stops the run and says how to go without it; ids are text', async () => {
    const dir = pinned()
    const failing = fakeNode()
    const orig = failing.call
    failing.call = async (calls, d) => (await orig(calls, d)).map((a, i) => (calls[i]!.method === 'eth_getBlockByNumber' && calls[i]!.params![0] === '0x3e8' ? { jsonrpc: '2.0' as const, id: a.id, error: { code: -32000, message: 'timeout' } } : a))
    const f = make(dir, failing)
    await expect(f.answer([rd('eth_blockNumber', [])])).rejects.toThrow('FORK_CACHE_OFFLINE=1 runs without')
    const node = fakeNode()
    const c = make(dir, node)
    node.call = async (calls, d) => (await fakeNode().call(calls, d)).map((x) => ({ ...x, id: String(x.id) }))
    expect((await c.answer([rd('eth_getStorageAt', [ADDR, '0x1', '0x1'], 'q')]))[0]!.id).toBe('q') // an id sent back as text is the id sent
  })

  test('the limit counts every request, retries included, and an empty or fractional value is refused', () => {
    outgoing.requests = 0
    const lines: string[] = []
    spendRequest(3, 'x', (l) => void lines.push(l))
    spendRequest(3, 'x', (l) => void lines.push(l))
    spendRequest(3, 'x', (l) => void lines.push(l))
    expect(lines).toEqual([])
    expect(() => spendRequest(3, 'suite', (l) => void lines.push(l))).toThrow('FORK_UPSTREAM_CAP of 3')
    expect(lines[0]).toContain('suite')
    outgoing.requests = 0
    expect(wholeFromEnv('X', { X: '5' })).toBe(5)
    expect(wholeFromEnv('X', {})).toBeUndefined()
    for (const bad of ['', ' ', '1.5', '-1', 'abc', '1e3', '9007199254740993']) expect(() => wholeFromEnv('X', { X: bad })).toThrow('whole number')
  })

  test('stopping ends the process with the code and takes the suite\'s anvil with it', async () => {
    const script = join(mkdtempSync(join(tmpdir(), 'fc-')), 'stop.ts')
    writeFileSync(script, `import { stopProcess } from ${JSON.stringify(join(import.meta.dir, 'fork-cache.ts'))}\nconst child = Bun.spawn(['sleep', '60'])\nconsole.log(child.pid)\nstopProcess('[fork-cache] STOP: test', 86)\n`)
    const proc = Bun.spawn(['bun', script], { stdout: 'pipe', stderr: 'pipe' })
    const pid = Number((await new Response(proc.stdout).text()).trim())
    expect(await proc.exited).toBe(86)
    await Bun.sleep(300)
    expect(() => process.kill(pid, 0)).toThrow()
  })

  test('a refused write is held in memory; a null line on disk is skipped; no block for the pin\'s number stops the run; one deadline for the start and the first read', async () => {
    const dir = pinned()
    const node = fakeNode()
    const c = make(dir, node)
    await c.answer([rd('eth_blockNumber', [])])
    expect(new Set(node.deadlines).size).toBe(1) // the chain id, the pin's hash and the call: one deadline
    chmodSync(folder(dir), 0o500)
    try {
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x5', '0x3e8'])])
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x5', '0x3e8'])])
    } finally {
      chmodSync(folder(dir), 0o700)
    }
    expect(asked(node, 'eth_getStorageAt')).toBe(1)
    writeFileSync(shardFile(dir, '1000'), `${JSON.stringify(['eth_getStorageAt', [ADDR, '0x6', '0x3e8']])}\tnull\r\n`)
    const later = fakeNode()
    await make(dir, later).answer([rd('eth_getStorageAt', [ADDR, '0x6', '0x3e8'])])
    expect(asked(later, 'eth_getStorageAt')).toBe(1)
    await expect(make(pinned(), fakeNode({ noPinBlock: true })).answer([rd('eth_blockNumber', [])])).rejects.toThrow('no block')
  })

  test('state and logs by a hash this run does not know are asked and not kept; a send is refused', async () => {
    const dir = pinned()
    const node = fakeNode()
    const c = make(dir, node)
    const stranger = { blockHash: hashOf(0x77) }
    for (let i = 0; i < 2; i++) {
      await c.answer([rd('eth_getStorageAt', [ADDR, '0x8', stranger]), rd('eth_getLogs', [{ address: '0x00000000000000000000000000000000000000aa', blockHash: hashOf(0x77) }])])
    }
    expect(asked(node, 'eth_getStorageAt')).toBe(2)
    expect(asked(node, 'eth_getLogs')).toBe(2)
    const [sent] = await c.answer([rd('eth_sendRawTransaction', ['0x01'])])
    expect(sent!.error?.code).toBe(-32601)
    expect(asked(node, 'eth_sendRawTransaction')).toBe(0)
  })

  test('an answer that does not carry the call\'s id is no answer: asked again, then the upstream has given up (exit 89), never an error for anvil', async () => {
    const lines: string[] = []
    const stop = (l: string) => void lines.push(l)
    let hits = 0
    const once = Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; hits++; return Response.json(hits === 1 ? { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate' } } : { jsonrpc: '2.0', id: b.id, result: 'ok' }) } })
    const always = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: null, error: { code: 429, message: 'slow down' } }) })
    const notObject = Bun.serve({ port: 0, fetch: () => Response.json(null) })
    const badBlock = Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; return Response.json({ jsonrpc: '2.0', id: b.id, result: { number: 'nope', hash: '0x1', timestamp: 7 } }) } })
    const down = Bun.serve({ port: 0, fetch: () => new Response('no', { status: 500 }) })
    const odd = Bun.serve({ port: 0, fetch: () => Response.json({ jsonrpc: '2.0', id: 0, error: { code: -32000, message: 'nope', data: { url: 'https://secret.example/key' } } }) })
    try {
      expect((await upstreamCall(`http://${once.url.host}/k`)([rd('x', [0], 'a')]))[0]!.result).toBe('ok')
      for (const server of [always, notObject, badBlock]) await expect(upstreamCall(`http://${server.url.host}/k`, undefined, stop)([rd(server === badBlock ? 'eth_getBlockByNumber' : 'x', ['0x1'])], Date.now() + 600)).rejects.toThrow('gave up')
      await expect(upstreamCall(`http://${down.url.host}/k`, undefined, stop)([rd('x', [0])])).rejects.toThrow('gave up')
      expect(lines.length).toBe(4)
      expect((await upstreamCall(`http://${odd.url.host}/k`)([rd('x', [0])]))[0]!.error).toEqual({ code: -32000, message: 'nope' })
    } finally {
      for (const x of [once, always, notObject, badBlock, down, odd]) x.stop(true)
    }
  })

  test('what cannot fail for a good reason is asked again, then exit 89: an error, a missing result, a wrong form, another block, a reply of one id twice; a revert is not a rate', async () => {
    const lines: string[] = []
    const stop = (l: string) => void lines.push(l)
    const serve = (reply: (b: RpcCall, n: number) => unknown) => {
      let n = 0
      return Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; return Response.json(reply(b, ++n)) } })
    }
    const err = (b: RpcCall, code: unknown, message: string) => ({ jsonrpc: '2.0', id: b.id, error: { code, message } })
    const ok = (b: RpcCall, result: unknown) => ({ jsonrpc: '2.0', id: b.id, result })
    const trieOnce = serve((b, n) => (n === 1 ? err(b, -32000, 'missing trie node') : ok(b, '0x01')))
    const trie = serve((b) => err(b, -32000, 'missing trie node'))
    const noResult = serve((b) => ({ jsonrpc: '2.0', id: b.id }))
    const notHex = serve((b) => ok(b, 'zz'))
    const otherBlock = serve((b) => ok(b, { number: '0x21', hash: hashOf(0x21), timestamp: '0x1' }))
    const otherHash = serve((b) => ok(b, { number: '0x20', hash: hashOf(0x99), timestamp: '0x1' }))
    const twice = serve((b) => [ok(b, '0x01'), ok(b, '0x02')])
    const asString = serve((b, n) => (n === 1 ? err(b, '429', 'slow down') : ok(b, '0x01')))
    const revert = serve((b) => err(b, 3, 'execution reverted: rate limit exceeded'))
    const all = [trieOnce, trie, noResult, notHex, otherBlock, otherHash, twice, asString, revert]
    const at = (x: { url: URL }) => `http://${x.url.host}/k`
    try {
      expect((await upstreamCall(at(trieOnce))([rd('eth_getStorageAt', [ADDR, '0x0', '0x1'])]))[0]!.result).toBe('0x01')
      expect((await upstreamCall(at(asString))([rd('x', [0])]))[0]!.result).toBe('0x01') // 429 as text is a rate
      const r = (await upstreamCall(at(revert))([rd('eth_call', [{}, 'latest'])]))[0]!
      expect(r.error?.code).toBe(3) // a revert is an answer, whatever its words
      for (const [server, call] of [[trie, rd('eth_getStorageAt', [ADDR, '0x0', '0x1'])], [noResult, rd('eth_getCode', [ADDR, '0x1'])], [notHex, rd('eth_getBalance', [ADDR, '0x1'])], [otherBlock, rd('eth_getBlockByNumber', ['0x20', false])], [otherHash, rd('eth_getBlockByHash', [hashOf(0x20), false])], [twice, rd('x', [0])]] as const) {
        await expect(upstreamCall(at(server), undefined, stop)([call], Date.now() + 600)).rejects.toThrow('gave up')
      }
      expect(lines.length).toBe(6)
      // an eth_call or a log read keeps giving its error
      expect((await upstreamCall(at(trie))([rd('eth_call', [{}, 'latest'])]))[0]!.error?.message).toBe('missing trie node')
    } finally {
      for (const x of all) x.stop(true)
    }
  }, 20_000)

  test('the forms: 0x is no slot, no balance, no nonce (a node without the state says it); nothing reaches the disk', async () => {
    const dir = pinned()
    const lines: string[] = []
    const zero = Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; return Response.json({ jsonrpc: '2.0', id: b.id, result: b.method === 'eth_chainId' ? '0x2105' : b.method === 'eth_getBlockByNumber' ? { number: '0x3e8', hash: hashOf(1000), timestamp: '0x1' } : '0x' }) } })
    try {
      for (const call of [rd('eth_getStorageAt', [ADDR, '0x1', '0x3e8']), rd('eth_getBalance', [ADDR, '0x3e8']), rd('eth_getTransactionCount', [ADDR, '0x3e8'])]) {
        const c = new ForkCache({ dir, label: 't', expectChainId: 8453, call: (calls, _d, nullOk) => upstreamCall(`http://${zero.url.host}/k`, undefined, (l) => void lines.push(l))(calls, Date.now() + 500, nullOk) })
        await c.answer([rd('eth_blockNumber', [])]) // the start: chain id and the pin's hash, which the server answers
        await c.answer([{ ...call, params: call.params }])
      }
      expect(lines.length).toBe(3)
      expect(lines[0]).toContain('eth_getStorageAt')
      for (const f of readdirSync(folder(dir))) expect(readFileSync(join(folder(dir), f), 'utf8')).toBe('')
    } finally {
      zero.stop(true)
    }
  }, 20_000)

  test('a null block is no answer at or under the pin or for a hash this run knows, and is one above the pin or for a hash it does not; an error that is no object is no answer; no fetch after the deadline', async () => {
    const lines: string[] = []
    const stop = (l: string) => void lines.push(l)
    let hits = 0
    const nulls = Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; hits++; return Response.json({ jsonrpc: '2.0', id: b.id, result: null }) } })
    const stringError = Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; return Response.json({ jsonrpc: '2.0', id: b.id, error: 'boom' }) } })
    const proof = Bun.serve({ port: 0, async fetch(req) { const b = (await req.json()) as RpcCall; return Response.json({ jsonrpc: '2.0', id: b.id, result: { address: ADDR, balance: '0x0' } }) } })
    const url = (x: { url: URL }) => `http://${x.url.host}/k`
    const above = (c: RpcCall) => Number(c.params![0]) > HEAD
    try {
      const under = rd('eth_getBlockByNumber', ['0x10', false])
      await expect(upstreamCall(url(nulls), undefined, stop)([under], Date.now() + 500, above)).rejects.toThrow('gave up on eth_getBlockByNumber')
      expect((await upstreamCall(url(nulls))([rd('eth_getBlockByNumber', ['0x7777', false])], Date.now() + 500, above))[0]!.result).toBeNull()
      await expect(upstreamCall(url(nulls), undefined, stop)([rd('eth_getBlockByNumber', ['0x7777', false])], Date.now() + 500)).rejects.toThrow('gave up') // the default says no
      await expect(upstreamCall(url(stringError), undefined, stop)([rd('x', [0])], Date.now() + 500)).rejects.toThrow('gave up')
      await expect(upstreamCall(url(proof), undefined, stop)([rd('eth_getProof', [ADDR, [], '0x1'])], Date.now() + 500)).rejects.toThrow('gave up on eth_getProof')
      hits = 0
      await expect(upstreamCall(url(nulls), undefined, stop)([rd('x', [0])], Date.now() - 1)).rejects.toThrow('gave up')
      expect(hits).toBe(0)
      // what the cache tells upstreamCall: a null block is allowed above the pin and for a hash it does not know, never at or under the pin or for the pin's hash
      for (const newest of [false, true]) {
        const c = make(newest ? mkdtempSync(join(tmpdir(), 'fc-')) : pinned(), fakeNode(), { newest })
        await c.answer([rd('eth_blockNumber', [])])
        const allowed = (m: string, p: string) => c['nullAllowed'](rd(m, [p, false]))
        expect([allowed('eth_getBlockByNumber', '0x3e8'), allowed('eth_getBlockByNumber', '0x3e9'), allowed('eth_getBlockByHash', hashOf(1000)), allowed('eth_getBlockByHash', hashOf(5))]).toEqual([false, true, false, true])
      }
    } finally {
      for (const x of [nulls, stringError, proof]) x.stop(true)
    }
  }, 20_000)

  test('FORK_CACHE_OFFLINE takes 1 or nothing', async () => {
    const run = async (value: string) => {
      const { FORK_CACHE: _gone, ...env } = process.env
      const p = Bun.spawn(['bun', '-e', `import { startForkProxy } from ${JSON.stringify(join(import.meta.dir, 'index.ts'))}; process.env.X = 'http://127.0.0.1:1/'; startForkProxy('X'); process.exit(0)`], { env: { ...env, FORK_CACHE_DIR: mkdtempSync(join(tmpdir(), 'fc-')), FORK_CACHE_OFFLINE: value }, stdout: 'pipe', stderr: 'pipe' })
      const text = await new Response(p.stderr).text()
      if (value === 'yes') expect(text).not.toContain('yes') // the value is not written: it may be a URL put there by mistake
      return p.exited
    }
    expect(await run('yes')).toBe(87)
    expect(await run('')).toBe(0)
  })

  test('nothing but chain data is on disk: no URL, no key', async () => {
    const dir = pinned()
    await make(dir, fakeNode()).answer([rd('eth_getStorageAt', [ADDR, '0x1', 'latest'])])
    const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]))
    for (const f of walk(dir)) expect(readFileSync(f, 'utf8')).not.toMatch(/https?:\/\//)
    expect(existsSync(join(dir, 'chains.json'))).toBe(false)
  })
})

