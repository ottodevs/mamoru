// USDC funding on an anvil fork by storage write, so no e2e depends on a whale that Circle may blacklist
// (Binance 0x28C6c062 is, on mainnet since Oct 2026; e2e audit 4 Nov).
import { encodeAbiParameters, keccak256, pad, toHex, type Address } from 'viem'
import { erc20Abi } from '@mamoru/registry'
import type { Lab } from '../../../packages/scenarios/fixtures/lab.ts'

/** FiatTokenV2: `balanceAndBlacklistStates` (address => uint256, bit 255 = blacklisted, the rest the balance) sits at slot 9. */
const BALANCE_SLOT = 9n

/** Adds `amount` to `to`'s USDC balance on the fork and checks the token reports it. Throws when the slot is wrong. */
export async function fundUsdc(lab: Lab, token: Address, to: Address, amount: bigint): Promise<void> {
  const balanceOf = () => lab.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [to] }) as Promise<bigint>
  const before = await balanceOf()
  const slot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [to, BALANCE_SLOT]))
  await lab.rpc('anvil_setStorageAt', [token, slot, pad(toHex(before + amount), { size: 32 })])
  const after = await balanceOf()
  if (after !== before + amount) throw new Error(`USDC storage write did not take: ${before} -> ${after}, wanted +${amount} (slot ${BALANCE_SLOT} wrong?)`)
}

/** A deposit as an owner makes one: a USDC transfer to `to`, with its event, from an address funded for it. */
export async function depositUsdc(lab: Lab, token: Address, to: Address, amount: bigint): Promise<void> {
  const from = pad(toHex(BigInt(to) ^ 1n), { size: 20 })
  await fundUsdc(lab, token, from, amount)
  await lab.whaleTransfer('USDC', from, to, amount)
}

/**
 * In front of the fork's upstream (`url`): eth_getLogs answered with nothing. For a run whose Safe is born on the fork, which
 * has no event before it, over a public node: mainnet.base.org refuses a range over 200 blocks, and the operator's look for
 * deposits, 10,000 at a time, then never ends. The logs of the fork's own blocks are anvil's.
 */
export function withoutOldLogs(url: string): { url: string; stop: () => void } {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const body = await req.text()
      const msg = JSON.parse(body) as { id?: unknown; method?: string }
      if (msg.method === 'eth_getLogs') return Response.json({ jsonrpc: '2.0', id: msg.id, result: [] })
      const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body })
      return new Response(await res.text(), { status: res.status, headers: { 'content-type': 'application/json' } })
    },
  })
  return { url: `http://127.0.0.1:${server.port}/`, stop: () => void server.stop(true) }
}

/** Anvil's `finalized` tag trails the head by 2 epochs (64 blocks at the default 32 slots) and moves only as blocks are mined.
 *  The operator decides terminal convert/bridge answers at `finalized` (otto/mamoru#285), so an e2e that needs one mines past it. */
export async function advanceFinality(lab: Lab, blocks = 70): Promise<void> {
  const sent = (await lab.client.getBlockNumber({ cacheTime: 0 })) as bigint
  await lab.rpc('anvil_mine', [`0x${blocks.toString(16)}`])
  const fin = (await lab.client.getBlock({ blockTag: 'finalized' })).number as bigint
  if (fin < sent) throw new Error(`finalized ${fin} did not pass block ${sent} after mining ${blocks}`)
}

/** A fork pinned at an older block starts with that block's clock, while the operator decides deadlines against the later
 *  of the wall clock and the head (a gas reserve swap's deadline is the head's time plus minutes, so it is born expired:
 *  RESERVE_SWAP_EXPIRED, e2e v4/v5 on 4 Nov). Moves the fork's clock to now; a fork already there is left alone. */
export async function catchUpClock(lab: Lab): Promise<void> {
  const behind = Math.floor(Date.now() / 1000) - Number(await lab.timestamp())
  if (behind > 0) await lab.warp(behind)
}

/** Anvil's fork upstream settings for the Base e2e: anvil's defaults (its own 330 CU/s throttle, 5 retries), which the
 *  keyed provider needs (it answers 429 past ~30 req/s). FORK_CUPS sets another rate, FORK_CUPS=0 none. Extra retry and
 *  backoff flags were tried on 4 Nov and anvil 1.7.1 then deadlocked mid-run (no block, every thread in a futex wait). */
export function forkUpstreamArgs(): string[] {
  const cups = process.env.FORK_CUPS
  return cups === undefined ? [] : cups === '0' ? ['--no-rate-limit'] : ['--compute-units-per-second', cups]
}
