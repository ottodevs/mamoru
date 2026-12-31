// otto/mamoru#652: the operator of Base started with an RPC of Ethereum watches its accounts' Safes there, through a purpose of its own;
// without one it says nothing of them, which the Worker tells ops.
import { afterAll, afterEach, expect, spyOn, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decodeFunctionData, encodeAbiParameters, encodeFunctionResult, type Hex } from 'viem'
import { socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { ethereumRegistry } from '@mamoru/registry'
import { multicall3Abi, multicall3Of } from '@mamoru/rpc'
import { recoveryModuleCode } from '../../../packages/scenarios/recovery-module/index.ts'
import { bootOperator } from '../src/boot.ts'
import { registrableDomain } from '../src/rpc-proxy.ts'

const env = { ...process.env }
const stops: (() => void)[] = []
afterEach(() => void (process.env = { ...env }))
afterAll(() => {
  for (const s of stops) s()
})
const SAFE = `0x${'5a'.repeat(20)}`
const NOBODY = { guardiansApprovalCount: 0n, newThreshold: 0n, executeAfter: 0n, newOwners: [] }

/** A node where no Safe of an account is deployed and nothing waits. `asked`: the Safes it was asked about in a batch. */
function node(chainId: number) {
  const asked: string[] = []
  const answer = (method: string, params: unknown[]): unknown => {
    if (method === 'eth_chainId') return `0x${chainId.toString(16)}`
    if (method === 'eth_getBalance') return '0x0'
    if (method === 'eth_blockNumber') return '0x64'
    if (method === 'eth_getBlockByNumber') return { number: '0x64', hash: `0x${'b0'.repeat(32)}`, timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}`, transactions: [] }
    if (method === 'eth_getCode') return recoveryModuleCode(params[0] as Hex) ?? '0x'
    const { to, data } = (params[0] ?? {}) as { to?: string; data: Hex }
    if (method !== 'eth_call' || to?.toLowerCase() !== multicall3Of(ethereumRegistry)!.toLowerCase()) return undefined
    const calls = decodeFunctionData({ abi: multicall3Abi, data }).args[0] as readonly { target: string; callData: Hex }[]
    const result = calls.map((c) => {
      if (c.callData === '0x0f28c97d') return { success: true, returnData: encodeAbiParameters([{ type: 'uint256' }], [BigInt(Math.floor(Date.now() / 1000))]) }
      if (c.target.toLowerCase() === SAFE) return { success: true, returnData: '0x' as Hex }
      asked.push(String((decodeFunctionData({ abi: socialRecoveryModuleAbi, data: c.callData }).args as readonly unknown[])[0]).toLowerCase())
      return { success: true, returnData: encodeFunctionResult({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', result: NOBODY }) }
    })
    return encodeFunctionResult({ abi: multicall3Abi, functionName: 'aggregate3', result })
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
  return { url: `http://127.0.0.1:${server.port}/`, asked }
}

async function boot(l1RpcUrl?: string) {
  const base = node(8453)
  const stateDir = mkdtempSync(join(tmpdir(), 'mamoru-boot-l1-watch-'))
  const ctx = { accountKey: 'k', chainId: 8453, address: SAFE, owners: [], saltNonce: '7', passkey: { credentialId: 'unit', x: '0x1', y: '0x1' } }
  const k = { accountKey: 'k', ctx, trusted: false, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 }
  writeFileSync(join(stateDir, 'accounts.json'), JSON.stringify({ accounts: { k } }))
  const op = await bootOperator({ rpcUrl: base.url, secret: randomBytes(32).toString('hex'), stateDir, port: 0, policyId: 'conservador-live-v2', ...(l1RpcUrl ? { l1RpcUrl } : {}) })
  stops.push(op.stop)
  return { base, op: op.operator }
}

test('with an RPC of Ethereum: a Safe that is not even deployed there is asked for, there, and the pass is a whole one', async () => {
  const l1 = node(1)
  const { op } = await boot(l1.url)
  expect(op.recoveriesView().others).toEqual([{ chainId: 1, passAt: null, requests: [] }])
  await op.tickRecoveryWatchEthereum()
  expect([...new Set(l1.asked)]).toEqual([SAFE])
  expect(op.recoveriesView().others).toEqual([{ chainId: 1, passAt: expect.any(String), requests: [] }])
})

test('without one: its answer says nothing of Ethereum', async () => {
  const { op } = await boot()
  await op.tickRecoveryWatchEthereum()
  expect('others' in op.recoveriesView()).toBe(false)
})

test('its first lines say how many operators the watch can tell apart: an alert when somebody has to name one, and not on a fork that asks one node', async () => {
  // Not an address of this machine for the operator, and nobody else's either.
  const away = () => node(1).url.replace('127.0.0.1', '0.0.0.0')
  const said = async (l1: string) => {
    const [log, err] = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})]
    try {
      await boot(l1)
      return [log, err].map((s) => s.mock.calls.map((c) => c.map(String).join(' ')).filter((l) => l.includes('the recovery watch of chain 1')))
    } finally {
      ;(log.mockRestore(), err.mockRestore())
    }
  }
  const none = 'no named operator: no new recovery there is told to its owner, only to ops'
  expect(await said(node(1).url)).toEqual([[], [expect.stringContaining(`has 1 provider and ${none}`)]])
  process.env.MAMORU_RECOVERY_WITNESSES = 'none'
  expect(await said(node(1).url)).toEqual([[expect.stringContaining('believes the one node that it has')], []])
  delete process.env.MAMORU_RECOVERY_WITNESSES
  process.env.MAMORU_L1_RPC_FALLBACKS = away()
  expect(await said(away())).toEqual([[], [expect.stringMatching(new RegExp(`^\\[alert\\] \\(MAMORU_RPC_OPERATORS\\).* has 2 providers and ${none}$`))]])
  process.env.MAMORU_RPC_OPERATORS = `${registrableDomain('0.0.0.0')}=somebody`
  expect(await said(away())).toEqual([[expect.stringContaining('has 2 providers and 1 named operator (somebody)')], []])
})
