import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { encodeAbiParameters, encodeFunctionResult, keccak256, toHex, type Hex } from 'viem'
import { safeAbi } from '@mamoru/registry'

// otto/mamoru#613, condition 7: the script that checks the providers before the flag goes on. Run whole, against nodes of this
// file that repeat the URL they were asked at in every error, as real ones do: nothing of a URL may reach the output.

const SAFE = '0x5a7e000000000000000000000000000000000001'
const HEAD = 100_000n
/** Each run is a process of its own, on a machine that may be busy. */
const SLOW = 60_000
const SCRIPT = new URL('../scripts/recovery-providers.ts', import.meta.url).pathname
const hashOf = (n: bigint): Hex => toHex(n + (1n << 200n), { size: 32 })

type Node = {
  final?: bigint | 'latest'
  /** Monad, whose head moves between the reads: what it answers for the latest block, one each time and then the last. */
  heads?: bigint[]
  /** How it answers for a hash it does not have: a JSON-RPC error, with the HTTP status it comes with. */
  unknown?: { code: number; message: string; http?: number } | 'answers'
  /** It says that of every hash, its own head's included. */
  noHash?: true
  /** It runs a call by hash in its latest block; `old`: only one by the hash of a block that is not among its last. */
  ignoresHash?: true | 'old'
  /** It refuses several requests in one batch. */
  noBatch?: true
  /** Asked for the block it called final by its number, it has another one. */
  rewrites?: true
  /** It is on a chain of its own: another block at the height of the final one. */
  forked?: true
  /** It has the state of its last blocks alone, and not of the final one. */
  pruned?: true
  chain?: Hex
  down?: number
}
const refusal: { code: number; message: string; http?: number } = { code: -32000, message: 'header for hash not found' }
const MONAD_SAYS = 'Block requested not found. Request might be querying historical state that is not available. If possible, reformulate query to point to more recent blocks'
let server: ReturnType<typeof Bun.serve>
const nodes = new Map<string, Node>()

const answer = (node: Node, url: string, method: string, params: unknown[]): { result?: unknown; error?: { code: number; message: string }; http?: number } => {
  const top = node.heads ? HEAD + 1_000n : HEAD
  const block = (n: bigint, other = !!node.forked && n === node.final) => ({ number: toHex(n), hash: hashOf(other ? n + (1n << 128n) : n), timestamp: '0x1', transactions: [] })
  if (method === 'eth_chainId') return { result: node.chain ?? (node.heads ? '0x8f' : '0x2105') }
  const latest = () => (node.heads ? (node.heads.length > 1 ? node.heads.shift()! : node.heads[0]!) : HEAD)
  if (method === 'eth_getBlockByNumber') {
    if (params[0] === 'latest') return { result: block(latest()) }
    if (params[0] === 'finalized') return { result: block(node.final === 'latest' ? latest() : (node.final ?? HEAD - 6_000n)) }
    const n = BigInt(params[0] as string)
    return { result: block(n, (node.rewrites || node.forked) && n === node.final) }
  }
  const { blockHash } = params[1] as { blockHash: Hex }
  const own = node.forked && node.final !== 'latest' && blockHash === hashOf(node.final! + (1n << 128n))
  const known = own ? (node.final as bigint) : BigInt(blockHash) - (1n << 200n)
  if (known < 0n || known > top || node.noHash) {
    if (node.unknown !== 'answers') {
      const { code, message, http } = node.unknown ?? refusal
      return { error: { code, message: `${message} (${url})` }, ...(http ? { http } : {}) }
    }
  }
  if (node.pruned && known < HEAD - 32n) return { error: { code: -32000, message: `historical state 0xab is not available (${url})` } }
  if (method === 'eth_getCode') return { result: '0x6080' }
  if (method === 'eth_getTransactionCount') return { result: '0x7' }
  const { data } = params[0] as { data: Hex }
  if (data === keccak256(toHex('getBlockNumber()')).slice(0, 10)) return { result: encodeAbiParameters([{ type: 'uint256' }], [node.ignoresHash === true || (node.ignoresHash && known < HEAD - 32n) || known < 0n || known > top ? HEAD : known]) }
  return { result: encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: [SAFE] }) }
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url)
      const node = nodes.get(url.pathname.split('/')[1]!)!
      if (node.down) return new Response(`upstream of ${req.url} is down`, { status: node.down })
      type Asked = { id: number; method: string; params: unknown[] }
      const asked = (await req.json()) as Asked | Asked[]
      const one = ({ id, method, params }: Asked) => ({ jsonrpc: '2.0', id, ...answer(node, req.url, method, params) })
      if (Array.isArray(asked)) return Response.json(node.noBatch ? { jsonrpc: '2.0', id: null, error: { code: -32600, message: `no batches (${req.url})` } } : asked.map(one))
      const { http, ...said } = one(asked)
      return Response.json(said, { status: http ?? 200 })
    },
  })
})
afterAll(() => server.stop(true))

const urlOf = (node: Node, i = 0) => {
  const at = `n${nodes.size}`
  nodes.set(at, node)
  return `http://synuser${i}:synpass${i}@127.0.0.1:${server.port}/${at}/synpathkey${i}?apikey=synquerykey${i}`
}
/** Runs the script as a person would. The keys are where a provider's URL has them: the path, the query and the user. */
const script = async (list: Node[], env: Record<string, string> = {}, args = ['--safe', SAFE, '--wait', '0']) => {
  const urls = list.map(urlOf)
  const proc = Bun.spawn([process.execPath, SCRIPT, ...args], { stdout: 'pipe', stderr: 'pipe', env: { PATH: process.env.PATH!, HOME: '/nonexistent', BASE_RPC_URL: urls[0] ?? '', MAMORU_RPC_TRUSTED: urls.slice(1).join(','), ...env } })
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { exit, lines: `${out}${err}`.split('\n').filter(Boolean) }
}
const failed = (lines: string[]) => lines.filter((l) => l.startsWith('     FAIL')).map((l) => l.replace(/^ +FAIL /, ''))

describe('the check of the providers (#613, condition 7)', () => {
  test('a good provider passes, and too few independent operators fail the whole', async () => {
    const { exit, lines } = await script([{}, {}])
    expect([failed(lines), lines.at(-5), exit]).toEqual([[], 'chain 8453: 2 of 2 providers pass', 1])
    // The upstream's own company has to be known, or none of the others is known to be another.
    expect(lines.at(-2)).toBe('FAIL the upstream is run by nobody named in MAMORU_RPC_OPERATORS: any other provider could be the same company, so none counts')
    expect(lines.at(-1)).toBe("FAIL independent operators to confirm a recovery, the upstream's not counted: 0, 2 needed")
    expect(lines.filter((l) => l.startsWith('ok'))).toEqual(['ok   provider 1, the upstream: run by nobody named in MAMORU_RPC_OPERATORS', 'ok   provider 2: run by nobody named in MAMORU_RPC_OPERATORS', 'ok   the blocks provider 1 calls final are the same at another provider: 2', 'ok   the blocks provider 2 calls final are the same at another provider: 1'])
  }, SLOW)

  test('only "no such block" refuses a hash: whatever else a provider answers proves nothing', async () => {
    const both = (why: string) => ['code at a hash no block has is refused', 'a call at a hash no block has is refused', 'a nonce at a hash no block has is refused'].map((l) => `${l}: ${why}`)
    const cases: Array<[NonNullable<Node['unknown']>, string[]]> = [
      [{ code: -32001, message: 'block not found: hash 0xab' }, []],
      [{ code: -32000, message: 'hash 0xab is not currently canonical' }, []],
      // Monad's nodes, with the code of a request they do not understand or with one of their own.
      [{ code: -32602, message: MONAD_SAYS }, []],
      [{ code: -32014, message: MONAD_SAYS }, []],
      [{ code: -32602, message: 'header not found' }, []],
      // The same with an HTTP status of its own.
      [{ code: -32000, message: 'Unknown block', http: 400 }, []],
      ['answers', both('it answered for a block that does not exist')],
      [{ code: -32005, message: 'request rate exceeded' }, both('rate limited or out of quota')],
      [{ code: -32000, message: 'too many requests for this block, not found in cache' }, both('rate limited or out of quota')],
      [{ code: -32602, message: 'invalid argument 1: unexpected field' }, both('a request it does not understand (JSON-RPC error -32602)')],
      // It names a block, and what it does not know is the parameter: it reads its latest state, whatever the hash.
      [{ code: -32000, message: 'unknown blockHash parameter' }, both('a request it does not understand (JSON-RPC error -32000)')],
      [{ code: -32000, message: 'block hash not supported, unknown field' }, both('a request it does not understand (JSON-RPC error -32000)')],
      [{ code: -32601, message: 'the method for this block does not exist' }, both('a request it does not understand (JSON-RPC error -32601)')],
      [{ code: -32600, message: 'refused' }, both('a request it does not understand (JSON-RPC error -32600)')],
      [{ code: -32603, message: 'internal', http: 502 }, both('JSON-RPC error -32603')],
    ]
    const ran = await Promise.all(cases.map(([unknown]) => script([{ unknown }])))
    expect(ran.map(({ lines }, i) => [cases[i]![0], failed(lines)])).toEqual(cases)
  }, SLOW)

  test('one that says "no such block" of its own head too has not shown that it reads hashes', async () => {
    const { lines } = await script([{ noHash: true, unknown: { code: -32602, message: MONAD_SAYS } }])
    const unread = ['state of the head by its hash', 'a nonce by the hash of the head', 'a call by hash runs in that block', 'state of the same block, later'].map((l) => `${l}: unknown block`)
    const unproven = ['code', 'a call', 'a nonce'].map((l) => `${l} at a hash no block has is refused: not asked: it fails the same request for a block it has`)
    expect(failed(lines)).toEqual([...unread, ...unproven, 'state and nonces of the final block by its hash: unknown block'])
  }, SLOW)

  test('a provider that runs a call in its latest block, that calls its head final, or that is far behind, fails', async () => {
    const [ignores, old, eager, slow] = await Promise.all([script([{ ignoresHash: true }]), script([{ ignoresHash: 'old' }]), script([{ final: HEAD }]), script([{ final: HEAD - 9_500n }])])
    expect(failed(ignores.lines)).toEqual(['a call by hash runs in that block: it ran in another block', 'a call at a hash no block has is refused: not asked: it fails the same request for a block it has', 'state and nonces of the final block by its hash: it ran in another block'])
    expect(failed(old.lines)).toEqual(['state and nonces of the final block by its hash: it ran in another block'])
    // Base has a block every 200 ms: 1,500 of them are 5 minutes and 9,000 are 30.
    expect(failed(eager.lines)).toEqual(['finality is 0 blocks behind the head (0 to 0 in 7 asks): under 1500 in 7 of them: it calls blocks final that are not, or its nodes are not at one block'])
    expect(failed(slow.lines)).toEqual(['finality is 9500 blocks behind the head (9500 to 9500 in 7 asks): over 9000'])
  }, SLOW)

  test('on a chain final in seconds the finalized block is measured against the head of that moment, and one that calls its head final still fails', async () => {
    const monad = ['--safe', SAFE, '--chain', '143', '--wait', '0']
    // 200 blocks went by during the pause.
    const good = await script([{ heads: [HEAD, HEAD + 200n], final: HEAD + 198n }], {}, monad)
    expect([failed(good.lines), good.lines.filter((l) => l.includes('finality is'))]).toEqual([[], ['     ok   finality is 2 blocks behind the head (2 to 2 in 7 asks)']])
    // The head moves a block between each two reads: what it calls final is its head all the same.
    const moving = Array.from({ length: 60 }, (_, i) => HEAD + 200n + BigInt(i))
    for (const noBatch of [undefined, true] as const) expect(failed((await script([{ heads: [HEAD, ...moving], final: 'latest', noBatch }], {}, monad)).lines)).toEqual([expect.stringMatching(/^finality is [01] blocks behind the head \([01] to [01] in 7 asks\): under 2 in 7 of them: it calls blocks final that are not, or its nodes are not at one block$/)])
    // One that takes no batch, and answers so late that the chain moved as much as finality takes, proves nothing.
    const late = await script([{ noBatch: true, heads: [HEAD, ...Array.from({ length: 200 }, (_, i) => HEAD + 200n + 2n * BigInt(i))], final: 'latest' }], {}, monad)
    expect(failed(late.lines)).toEqual(['finalized block: too slow, or behind itself: a block it calls final cannot be told from its head'])
  }, SLOW)

  test('nodes of one provider that are not at one block are said, and are a failure only when most of the asks are under the least', async () => {
    const monad = ['--safe', SAFE, '--chain', '143', '--wait', '0']
    const FINAL = HEAD + 198n
    const at = (behind: number[], more: Partial<Node> = {}) => script([{ final: FINAL, heads: [HEAD, ...behind.map((b) => FINAL + BigInt(b))], ...more }], {}, monad)
    const said = (lines: string[]) => lines.filter((l) => l.includes('finality is')).map((l) => l.trim())
    const [good, ahead, bad] = await Promise.all([at([1, 2, 3, 1, 2, 2, 1]), at([-1, 2, 1, 2, 3, 2, 1]), at([1, 2, 3, 1, 2, 1, 1])])
    expect([failed(good.lines), said(good.lines)]).toEqual([[], ['ok   finality is 2 blocks behind the head (1 to 3 in 7 asks)']])
    expect([failed(ahead.lines), said(ahead.lines)]).toEqual([[], ['ok   finality is 2 blocks behind the head (-1 to 3 in 7 asks: its nodes are not at one block)']])
    expect(failed(bad.lines)).toEqual(['finality is 1 blocks behind the head (1 to 3 in 7 asks): under 2 in 4 of them: it calls blocks final that are not, or its nodes are not at one block'])
    // One that takes no batch is asked one by one.
    const apart = await at([2], { noBatch: true })
    expect([failed(apart.lines), said(apart.lines)]).toEqual([[], ['ok   finality is 2 blocks behind the head (2 to 2 in 7 asks)']])
  }, SLOW)

  test('a block it called final must be the same one later, and at another provider', async () => {
    const monad = ['--safe', SAFE, '--chain', '143', '--wait', '0']
    const node: Node = { heads: [HEAD, HEAD + 200n], final: HEAD + 198n }
    const ends = (lines: string[]) => lines.filter((l) => /^(ok  |FAIL) the blocks/.test(l))
    const same = (i: number) => `the blocks provider ${i} calls final are the same at another provider`
    const [rewrites, forked, alone] = await Promise.all([script([{ ...node, rewrites: true }], {}, monad), script([{ ...node }, { ...node, forked: true }, { ...node }], {}, monad), script([{ ...node }, { down: 503 }], {}, monad)])
    expect([failed(rewrites.lines), ends(rewrites.lines), rewrites.exit]).toEqual([['the blocks it called final are the same, later: another block at a height it had called final'], [], 1])
    // Each is right by itself. Which one is wrong is not said: only that they do not agree.
    expect([failed(forked.lines), ends(forked.lines), forked.exit]).toEqual([[], [`FAIL ${same(1)}: another block at provider 2`, `FAIL ${same(2)}: another block at provider 1, 3`, `FAIL ${same(3)}: another block at provider 2`], 1])
    expect(ends(alone.lines)).toEqual([`FAIL ${same(1)}: no other provider answered`])
    // Where nobody has to confirm a recovery, that alone makes the check fail.
    const ethereum = (other: Partial<Node>) => {
      const l1: Node = { chain: '0x1', final: HEAD - 68n }
      return script([], { MAMORU_L1_RPC_URL: urlOf(l1), MAMORU_L1_RPC_TRUSTED: urlOf({ ...l1, ...other }) }, ['--safe', SAFE, '--chain', '1', '--wait', '0'])
    }
    const [agree, differ] = [await ethereum({}), await ethereum({ forked: true })]
    expect([failed(agree.lines), agree.exit, failed(differ.lines), differ.exit]).toEqual([[], 0, [], 1])
  }, SLOW)

  test('on Ethereum the state of the final block is asked for: a node that keeps only its last ones cannot say that nothing is on its way', async () => {
    const ethereum = (node: Node) => script([], { MAMORU_L1_RPC_URL: urlOf({ chain: '0x1', final: HEAD - 68n, ...node }) }, ['--safe', SAFE, '--chain', '1', '--wait', '0'])
    const [good, pruned] = await Promise.all([ethereum({}), ethereum({ pruned: true })])
    expect([good.exit, failed(good.lines)]).toEqual([0, []])
    expect([pruned.exit, failed(pruned.lines)]).toEqual([1, ['state and nonces of the final block by its hash: JSON-RPC error -32000']])
  }, SLOW)

  test('on Base and Monad it is asked for as well: there two of them read how a recovery ended', async () => {
    const run = (node: Node, chain: string) => script([node], {}, ['--safe', SAFE, '--chain', chain, '--wait', '0'])
    const said = await Promise.all([run({}, '8453'), run({ pruned: true }, '8453'), run({ heads: [HEAD], final: HEAD - 40n, pruned: true }, '143')])
    expect(said.map(({ lines }) => failed(lines).filter((l) => l.startsWith('state')))).toEqual([[], ...Array(2).fill(['state and nonces of the final block by its hash: JSON-RPC error -32000'])])
  }, SLOW)

  test('nothing of a URL is printed, whatever fails and wherever it does', async () => {
    const runs = await Promise.all([
      script([{ down: 503 }, { down: 401 }, { unknown: { code: -32000, message: 'execution aborted' } }]),
      script([], { BASE_RPC_URL: 'https://synhostkey.example-rpc.test/synpathkey', MAMORU_RPC_TRUSTED: 'https://synhostkey2.example-rpc.test' }),
      script([], { BASE_RPC_URL: 'synuser:synpass@127.0.0.1/synpathkey' }),
      script([], { BASE_RPC_URL: 'synhost/synpathkey' }),
      script([{}], { MAMORU_RPC_OPERATORS: 'https://synhostkey.example-rpc.test/synpathkey=x' }),
      script([{}], {}, ['--safe', '0xsynsafe']),
    ])
    expect(runs.map((r) => [r.exit, r.lines.length > 0, r.lines.filter((l) => /syn|127\.0\.0\.1|example-rpc|https?:/.test(l))])).toEqual([[1, true, []], [1, true, []], [1, true, []], [2, true, []], [2, true, []], [2, true, []]])
    expect(failed(runs[0]!.lines)).toContain('latest block: HTTP 503')
  }, SLOW)
})
