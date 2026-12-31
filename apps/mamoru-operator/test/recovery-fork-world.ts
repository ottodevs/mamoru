// One local fork of Base, Ethereum or Monad with what the recovery fork tests need: accounts created as onboarding creates
// them, a relayer that signs before it broadcasts (as the Relayer does), time that can be moved, and the passkey's approvals.
// Lab chain ids and not the real ones, but where what is signed names several chains by theirs. The upstream goes through the loopback fork proxy, never in argv.
import { createPublicClient, createWalletClient, getAddress, http, keccak256, parseEventLogs, type Hex, type PublicClient, type TransactionReceipt, type WalletClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, monadRegistry, safeProxyFactoryAbi, type Registry } from '@mamoru/registry'
import { readGuardian, type GuardianRead } from '@mamoru/account/guardian'
import { accountSetup } from '@mamoru/account/recovery'
import { createProxyCall, webAuthnSigner } from '@mamoru/account/safe'
import { startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { assertLabChainId, assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import type { SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'

/** `blockTimeMs`: of the chain the fork is of. The lab chain id has none, and what the relay looks back is in seconds. */
export type ForkChain = { name: string; env: string; fallback: string; registry: Registry; labChainId: number; blockTimeMs: number }
export const FORK_BASE: ForkChain = { name: 'Base', env: 'BASE_FORK_RPC_URL', fallback: 'https://mainnet.base.org', registry: baseRegistry, labChainId: 84_531_337, blockTimeMs: 200 }
export const FORK_ETHEREUM: ForkChain = { name: 'Ethereum', env: 'L1_RPC_URL', fallback: 'https://ethereum-rpc.publicnode.com', registry: ethereumRegistry, labChainId: 11_331_337, blockTimeMs: 12_000 }
export const FORK_MONAD: ForkChain = { name: 'Monad', env: 'MONAD_RPC_URL', fallback: 'https://rpc.monad.xyz', registry: monadRegistry, labChainId: 14_331_337, blockTimeMs: 300 }

/** anvil's first dev account (public test key). */
const relayerKey = privateKeyToAccount('0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80')

export type SafeRead = Extract<GuardianRead, { kind: 'safe' }>
export type Fork = Awaited<ReturnType<typeof startFork>>

/** `ownId`: with the id of the chain it is of, for what is signed for several of them at once. Everything goes to this anvil all the same. */
export async function startFork(chain: ForkChain, ownId = false) {
  const chainId = ownId ? chain.registry.chainId : chain.labChainId
  const registry = chain.registry
  if (!process.env[chain.env]) process.env[chain.env] = chain.fallback
  if (!ownId) assertLabChainId(chainId)
  const proxy = startForkProxy(chain.env)
  const s = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = s.port as number
  s.stop(true)
  const argv = ['--fork-url', proxy.url, '--chain-id', String(chainId), '--host', '127.0.0.1', '--port', String(port), '--silent', '--no-request-size-limit']
  assertNoKeyInArgv(argv, [chain.env])
  const bin = Bun.which('anvil')
  if (!bin) throw new Error('anvil is not on PATH')
  const proc = Bun.spawn([bin, ...argv], { stdout: 'ignore', stderr: 'ignore', env: sanitizedEnv() })
  const stop = async () => {
    proc.kill()
    await proc.exited
    proxy.stop()
  }
  const url = `http://127.0.0.1:${port}/`
  const pc = createPublicClient({ transport: http(url, { timeout: 120_000 }), cacheTime: 0 }) as PublicClient
  const wc: WalletClient = createWalletClient({ transport: http(url, { timeout: 120_000 }), account: relayerKey })
  for (const deadline = Date.now() + 120_000; ; ) {
    if ((await pc.getChainId().catch(() => 0)) === chainId) break
    if (Date.now() > deadline) {
      await stop()
      throw new Error('anvil did not start')
    }
    await Bun.sleep(250)
  }
  const rpc = (method: string, params: unknown[] = []) => pc.request({ method, params } as never) as Promise<unknown>

  /** Signs, hands over the hash, then broadcasts, as the Relayer does. */
  const send = async (tx: { to: Address; data: Hex }, onSigned?: (hash: Hex, nonce: number) => void, only?: { nonce: number }): Promise<{ hash: Hex; receipt: TransactionReceipt }> => {
    const req = await wc.prepareTransactionRequest({ account: relayerKey, to: tx.to, data: tx.data, chain: null, type: 'eip1559', ...(only ? { nonce: only.nonce } : {}) } as never)
    const serialized = await relayerKey.signTransaction({ ...(req as object), chainId } as never)
    onSigned?.(keccak256(serialized), (req as { nonce: number }).nonce)
    const hash = await pc.sendRawTransaction({ serializedTransaction: serialized })
    return { hash, receipt: await pc.waitForTransactionReceipt({ hash }) }
  }
  /** The same as BridgeOut sends on Ethereum: the estimate and 30 % more, and nothing over `most`. */
  const capped = (most: bigint): typeof send => async (tx, ...more) => {
    const gas = ((await pc.estimateGas({ account: relayerKey.address, ...tx })) * 13n) / 10n
    if (gas > most) throw new Error(`it would be given ${gas} gas, and may take ${most}`)
    return send(tx, ...more)
  }
  const read = async (safe: Address, at?: Address, reg = registry): Promise<SafeRead> => {
    const r = await readGuardian(pc as never, safe, reg, at)
    if (r.kind !== 'safe') throw new Error(`no Safe: ${JSON.stringify(r)}`)
    return r
  }
  const warp = async (seconds: number | bigint) => {
    await rpc('evm_increaseTime', [`0x${seconds.toString(16)}`])
    await rpc('evm_mine')
  }
  // A fork of the day's pin starts with the pin's clock, and the code under test reads the wall clock (the age of a request, a
  // deadline). Moves the fork to now, as the e2e scripts do (`catchUpClock`, otto/mamoru#650). A fork of the head is left alone.
  const behind = Math.floor(Date.now() / 1000) - Number((await pc.getBlock()).timestamp)
  if (behind > 0) await warp(behind)
  /** An account as onboarding creates it: the passkey the one owner and, with `file`, the file the guardian inside the setup. */
  const createAccount = async (passkey: SoftwarePasskey, salt: bigint, file?: Address): Promise<Address> => {
    const call = createProxyCall(accountSetup([address('SafeWebAuthnSharedSigner', registry)], salt, webAuthnSigner(passkey.x, passkey.y, registry), registry, [], file), registry)
    const { receipt } = await send(call)
    return getAddress(parseEventLogs({ abi: safeProxyFactoryAbi, logs: receipt.logs, eventName: 'ProxyCreation' })[0]!.args.proxy) as Address
  }
  const blocks = (seconds: number) => Math.ceil((seconds * 1000) / chain.blockTimeMs)
  return { name: chain.name, chainId, registry, blocks, url, pc, relayer: relayerKey.address as Address, rpc, send, capped, read, warp, createAccount, stop }
}

function der(r: bigint, s: bigint): Uint8Array {
  const int = (v: bigint) => {
    let b = Buffer.from(v.toString(16).padStart(64, '0'), 'hex')
    while (b.length > 1 && b[0] === 0 && !(b[1]! & 0x80)) b = b.subarray(1)
    if (b[0]! & 0x80) b = Buffer.concat([Buffer.from([0]), b])
    return Buffer.concat([Buffer.from([0x02, b.length]), b])
  }
  const body = Buffer.concat([int(r), int(s)])
  return Buffer.concat([Buffer.from([0x30, body.length]), body])
}
const b64url = (b: Uint8Array | string) => Buffer.from(b).toString('base64url')

/** The passkey's approval of a prepared Safe transaction, as the browser sends it. */
export function approve(key: SoftwarePasskey, p: { safeTxHash: Hex; prepareId: string }): OwnerSignature {
  const a = key.assert(p.safeTxHash)
  return { prepareId: p.prepareId, authenticatorData: b64url(Buffer.from(a.authenticatorData.slice(2), 'hex')), clientDataJSON: b64url(a.clientDataJSON), signature: b64url(der(a.r, a.s)) }
}

/** A passkey's coordinates as the routes take them. */
export const coordinates = (k: SoftwarePasskey) => ({ x: `0x${k.x.toString(16).padStart(64, '0')}`, y: `0x${k.y.toString(16).padStart(64, '0')}` })
