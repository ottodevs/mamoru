import { afterEach, describe, expect, test } from 'bun:test'
import { toHex } from 'viem'
import { SETTLED_BACK_SECONDS, settledForkArgs } from './fork-funding.ts'

const HEAD = 76_000_000
const NOW = 1_798_000_000
let stop = () => {}
afterEach(() => stop())

/** An upstream whose block `n` was mined at `at(n)`. The first `refused` requests are answered with an error. */
function chain(at: (n: number) => number, refused = 0): string {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const { params } = (await req.json()) as { params: [string, boolean] }
      if (refused-- > 0) return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'busy' } })
      const n = params[0] === 'latest' ? HEAD : Number(params[0])
      return Response.json({ jsonrpc: '2.0', id: 1, result: { number: toHex(n), timestamp: toHex(at(n)) } })
    },
  })
  stop = () => void server.stop(true)
  return `http://127.0.0.1:${server.port}/`
}
const age = (args: string[], at: (n: number) => number) => NOW - at(Number(args[1]))

describe('a fork whose average price has settled (otto/mamoru#399)', () => {
  test('starts at a block older than the TWAP window, whatever the block time', async () => {
    for (const secondsPerBlock of [0.2, 0.3, 2, 12]) {
      const at = (n: number) => Math.floor(NOW - (HEAD - n) * secondsPerBlock)
      const args = await settledForkArgs(chain(at), '')
      stop()
      expect(args[0]).toBe('--fork-block-number')
      expect(age(args, at)).toBeGreaterThanOrEqual(SETTLED_BACK_SECONDS)
      expect(age(args, at)).toBeLessThanOrEqual(SETTLED_BACK_SECONDS * 2)
    }
  })

  test('a chain whose block time changed in the last half hour', async () => {
    const at = (n: number) => Math.floor(HEAD - n < 3_000 ? NOW - (HEAD - n) * 0.2 : NOW - 600 - (HEAD - n - 3_000) * 2)
    expect(age(await settledForkArgs(chain(at), ''), at)).toBeGreaterThanOrEqual(SETTLED_BACK_SECONDS)
  })

  test('a node that refuses once is asked again; a named block is taken as it is', async () => {
    const at = (n: number) => NOW - (HEAD - n) * 2
    expect(age(await settledForkArgs(chain(at, 1), ''), at)).toBeGreaterThanOrEqual(SETTLED_BACK_SECONDS)
    expect(await settledForkArgs('http://127.0.0.1:1/', '51811000')).toEqual(['--fork-block-number', '51811000'])
  })
})
