// otto/mamoru#615: the operator started with MAMORU_TEAM_SAFE, on Base and on Monad: the start goes on, it reads that Safe through its
// own RPC proxy, all of it from one block, and it is offered only once the app says the same one.
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFunctionData, encodeFunctionResult, getAddress, isAddressEqual, pad, zeroAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, monadRegistry, safeAbi } from '@mamoru/registry'
import { settingsResponseSignature } from '@mamoru/operator-auth'
import { COMPAT_HANDLER_141, teamSafe, teamSafeConfig, teamSafeIds, type TeamSafeIds } from '@mamoru/account/team-safe'
import { GUARD_STORAGE_SLOT } from '@mamoru/account/backup-owner'
import { COMPAT_HANDLER_141_CODE, SAFE_L2_141_CODE, SAFE_PROXY_141_CODE } from '../../../packages/scenarios/team-safe/code.ts'
import { bootOperator } from '../src/boot.ts'

const TEAM = teamSafe(['a1', 'a2'].map((b) => getAddress(`0x${b.repeat(20)}`)))
const teams = { current: TEAM, beta: null, former: [] }
const BLOCK = `0x${'b0'.repeat(32)}`
const secret = randomBytes(32).toString('hex')
const env = { ...process.env }
const stops: (() => void)[] = []
afterEach(() => void (process.env = { ...env }))
afterAll(() => {
  for (const s of stops) s()
})

/** A node of `chainId` with the team's Safe there, as it should be but for `nonce`. `blocks`: the ones that what it was asked of that Safe named. */
function node(chainId: number, nonce = 0n) {
  const blocks = new Set<string>()
  const singleton = address('SafeL2_141', chainId === 143 ? monadRegistry : baseRegistry)
  const answer = (method: string, params: unknown[]): unknown => {
    const [a, b, c] = params as [never, never, never]
    const of = (at: Address, block: unknown) => {
      if (isAddressEqual(at, TEAM.address)) blocks.add(JSON.stringify(block))
      return at
    }
    switch (method) {
      case 'eth_chainId': return `0x${chainId.toString(16)}`
      case 'eth_getBalance': return '0x0'
      case 'eth_blockNumber': return '0x64'
      case 'eth_getBlockByNumber': return { number: '0x64', hash: BLOCK, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`, transactions: [] }
      case 'eth_getCode': {
        const at = of(a, b)
        return isAddressEqual(at, TEAM.address) ? SAFE_PROXY_141_CODE : isAddressEqual(at, singleton) ? SAFE_L2_141_CODE : isAddressEqual(at, COMPAT_HANDLER_141) ? COMPAT_HANDLER_141_CODE : '0x'
      }
      case 'eth_getStorageAt': return (of(a, c), pad(BigInt(b) === 0n ? singleton : (b as Hex) === GUARD_STORAGE_SLOT ? zeroAddress : COMPAT_HANDLER_141, { size: 32 }))
      case 'eth_call': {
        const { to, data } = a as { to: Address; data: Hex }
        if (!isAddressEqual(of(to, b), TEAM.address)) return undefined
        const { functionName } = decodeFunctionData({ abi: safeAbi, data })
        const result = { getOwners: TEAM.owners, getThreshold: 2n, nonce, getModulesPaginated: [[], '0x0000000000000000000000000000000000000001'] }[functionName as string]
        return encodeFunctionResult({ abi: safeAbi, functionName, result } as never)
      }
    }
    return undefined
  }
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { id: number; method: string; params?: unknown[] } | { id: number; method: string; params?: unknown[] }[]
      const one = (r: { id: number; method: string; params?: unknown[] }) => {
        const result = answer(r.method, r.params ?? [])
        return { jsonrpc: '2.0', id: r.id, ...(result === undefined ? { error: { code: -32601, message: 'stub' } } : { result }) }
      }
      return Response.json(Array.isArray(body) ? body.map(one) : one(body))
    },
  })
  stops.push(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}/`, blocks }
}

/** The app, with these team Safes. */
function app(teamSafes: TeamSafeIds) {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch() {
      const text = JSON.stringify({ versions: [], betaAccounts: [], teamSafes, servedAt: new Date().toISOString() })
      return new Response(text, { headers: { 'x-mamoru-sig': await settingsResponseSignature(secret, text, Math.floor(Date.now() / 60_000)) } })
    },
  })
  stops.push(() => server.stop(true))
  return `http://127.0.0.1:${server.port}/`
}

const boot = async (chainId: number, o: { nonce?: bigint; settingsUrl?: string; accounts?: Record<string, unknown> } = {}) => {
  const n = node(chainId, o.nonce)
  const stateDir = mkdtempSync(join(tmpdir(), `mamoru-boot-team-${chainId}-`))
  if (o.accounts) writeFileSync(join(stateDir, 'accounts.json'), JSON.stringify({ accounts: o.accounts }))
  const op = await bootOperator({ rpcUrl: n.url, secret, stateDir, port: 0, ...(o.settingsUrl ? { settingsUrl: o.settingsUrl } : {}), policyId: chainId === 143 ? 'lab-wmon-usdc-monad-v1' : 'conservador-live-v2' })
  stops.push(op.stop)
  return { ...n, reads: op.operator.cfg.teamSafe }
}

for (const [chainId, registry] of [[8453, baseRegistry], [143, monadRegistry]] as const) {
  describe(`MAMORU_TEAM_SAFE at the start, chain ${chainId} (#615)`, () => {
    test('read through the proxy, all from one block, and offered once the app has the same one', async () => {
      process.env.MAMORU_TEAM_SAFE = teamSafeConfig(TEAM)
      const { reads, blocks } = await boot(chainId, { settingsUrl: app(teamSafeIds(teams)) })
      expect(reads!.chains.map((c) => [c.chainId, c.registry])).toEqual([[chainId, registry]])
      await reads!.read(60_000)
      expect([reads!.standing(TEAM), reads!.offered(TEAM)]).toEqual(['good', TEAM])
      expect([...blocks]).toEqual([JSON.stringify({ blockHash: BLOCK, requireCanonical: true })])
    })

    test('one that has sent a transaction, an app with another one, and an app that does not say: offered to nobody', async () => {
      process.env.MAMORU_TEAM_SAFE = teamSafeConfig(TEAM)
      const other = { current: `0x${'5a'.repeat(20)}:${'5a'.repeat(8)}`, beta: null, former: [] }
      for (const [o, standing] of [[{ nonce: 1n, settingsUrl: app(teamSafeIds(teams)) }, 'wrong'], [{ settingsUrl: app(other) }, 'good'], [{}, 'good']] as const) {
        const { reads } = await boot(chainId, o)
        await reads!.read(60_000)
        expect([reads!.standing(TEAM), reads!.offered(TEAM)]).toEqual([standing, null])
      }
    })

    test('taken out while an account has it: said at the start, and the operator starts (#613)', async () => {
      const ctx = { accountKey: 'k', chainId, address: `0x${'5a'.repeat(20)}`, owners: [], saltNonce: '7', passkey: { credentialId: 'unit', x: '0x1', y: '0x1' } }
      const accounts = { k: { accountKey: 'k', ctx, trusted: false, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0, teamGuardians: [TEAM.address.toLowerCase()] } }
      const said: string[] = []
      const log = console.error
      console.error = (...a: unknown[]) => void said.push(a.join(' '))
      try {
        await boot(chainId, { accounts })
        expect(said.filter((l) => l.includes('MAMORU_TEAM_SAFE_FORMER'))).toEqual([expect.stringMatching(/^\[alert\] 0x[0-9a-f]{6}…[0-9a-f]{6}, the team's guardian of 1 account\(s\), .* k$/)])
        said.length = 0
        process.env.MAMORU_TEAM_SAFE = teamSafeConfig(TEAM)
        await boot(chainId, { accounts })
        expect(said.filter((l) => l.includes('MAMORU_TEAM_SAFE_FORMER'))).toEqual([])
      } finally {
        console.error = log
      }
    })

    test('not set: nothing of it runs. A value that cannot be read stops the start', async () => {
      const { reads, blocks } = await boot(chainId)
      expect([reads, [...blocks]]).toEqual([undefined, []])
      process.env.MAMORU_TEAM_SAFE = TEAM.address
      await expect(boot(chainId)).rejects.toThrow('MAMORU_TEAM_SAFE is not')
    })
  })
}
