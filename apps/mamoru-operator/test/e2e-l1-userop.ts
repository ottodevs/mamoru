// E2E of the L1 userOp path (otto/mamoru#180) on an anvil fork of Ethereum that keeps chain id 1.
//
// USDC sits at a Mamoru account's counterfactual address on Ethereum: no code, no ETH. One ERC-4337 v0.7 userOp,
// signed by the passkey alone, deploys the Safe (initCode, same setup as Base), pays its gas in USDC through Pimlico's
// live SingletonPaymasterV7 (0x7777…834C) and, in the same batch, deposits to the same Safe on Base, through the real
// BridgeOut: Across, and CCTP V2 (the default when it pays more) with the mint on a Base fork. The operator's own
// bundler (startLiveBundler) bundles it: its relayer sends handleOps as beneficiary and the EntryPoint refunds it from
// the paymaster's deposit. Circle's attestation is played by a fork attester on Base.
//
// The paymaster is the real contract on the fork. Its paymasterData is normally signed by Pimlico's service; here a
// dev key is written into its signers mapping (anvil_setStorageAt), and the fork paymaster below signs the same
// ERC-20-mode layout at the Chainlink ETH/USD price. No API key, nothing sent to a real chain.
//
// Run: nix shell nixpkgs#foundry --command bun apps/mamoru-operator/test/e2e-l1-userop.ts
// Upstream RPCs: E2E_L1_RPC_URL / E2E_RPC_URL, else public nodes (e2e-env.ts); never the live operator's.
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { concat, createPublicClient, encodeAbiParameters, encodeFunctionData, http, keccak256, numberToHex, pad, parseAbi, parseEventLogs, sliceHex, toHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { toPackedUserOperation, type UserOperation } from 'viem/account-abstraction'
import type { AccountContext, Address, OwnerSignature, OwnerTxToSign } from '@mamoru/domain'
import { address, baseRegistry, entryPointV07Abi, erc20Abi } from '@mamoru/registry'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { P256_N } from '@mamoru/account/live'
import { passkeyOwner } from '@mamoru/account/passkey-owner'
import { userOpLogs, type PaymasterFields } from '@mamoru/account/userop'
import { anvilBinary, assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { ACROSS_SPOKE_POOL, BASE_USDC, BridgeOut, L1_BUNDLER_TIMEOUT_MS, L1_HANDLE_OPS_GAS, L1_USDC, type Fetch } from '../src/bridge-out.ts'
import { startLiveBundler, type LiveBundler } from '../src/bundler.ts'
import { burnMatches, FINALITY_STANDARD, MESSAGE_TRANSMITTER_V2, messageTransmitterV2Abi } from '../src/cctp.ts'
import { Relayer } from '../src/relayer.ts'
import { HttpError } from '../src/operator.ts'
import { checkPimlicoErc20, L1Bundler, MAX_CONSTANT_FEE, PIMLICO_ERC20_PAYMASTER_V07, RpcRefused, type Erc20Paymaster, type GasPrice } from '../src/paymaster.ts'
import { fundUsdc } from './fork-funding.ts'
import { clearProductionEnv, e2eUpstream } from './e2e-env.ts'

const CHAINLINK_ETH_USD = '0x5f4eC3Df9cbd43714FE2740f5E3616155c5b8419' as const
const AMOUNT = 150_000_000n
/** A dev key the fork paymaster signs with, written into the real paymaster's signers mapping. */
const PM_SIGNER = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
/** Fresh random relayer keys. Not anvil's dev accounts: on mainnet those carry EIP-7702 delegations to sweeper
 * contracts that forward any ETH they receive, the EntryPoint's refund included (seen on this fork). */
const L1_RELAYER_KEY: Hex = generatePrivateKey()
const BASE_RELAYER_KEY: Hex = generatePrivateKey()
/** Plays Circle's attester on the Base fork. */
const ATTESTER = privateKeyToAccount(generatePrivateKey())
const attestableAbi = parseAbi(['function attesterManager() view returns (address)', 'function enableAttester(address newAttester)', 'function setSignatureThreshold(uint256 newSignatureThreshold)'])
const supplyAbi = parseAbi(['function totalSupply() view returns (uint256)'])
const TREASURY = '0x000000000000000000000000000000000000beef' as const
/** otto/mamoru#511: the Ethereum fork's base fee, pinned. Forked as is, it carries mainnet's base fee of the moment, and
 * BridgeOut refuses a bundle whose bound (handleOps gas x 2 x gas price) crosses DAILY_BUDGET_WEI (0.005 ETH): with
 * ~1.2M gas that is any gas price above ~2 gwei, i.e. a mainnet base fee above ~1 gwei next to anvil's 1 gwei priority
 * fee. 0.1 gwei is a typical mainnet base fee (18 Oct: 0.04 gwei); the bundle is then ~1.1 gwei a gas on every run. */
const FORK_BASE_FEE_WEI = 100_000_000n

let failures = 0
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? '✓' : '✗'} ${what}`)
  if (!ok) failures++
}
const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e) => (e instanceof HttpError ? e.code : `unexpected: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`),
  )
const fmt = (raw: bigint) => (Number(raw) / 1e6).toFixed(4)

const pmAbi = parseAbi([
  'struct PackedUserOperation { address sender; uint256 nonce; bytes initCode; bytes callData; bytes32 accountGasLimits; uint256 preVerificationGas; bytes32 gasFees; bytes paymasterAndData; bytes signature; }',
  'function signers(address) view returns (bool)',
  'function getHash(uint8 mode, PackedUserOperation userOp) view returns (bytes32)',
])
const chainlinkAbi = parseAbi(['function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)'])

// otto/mamoru#450: never the live operator's providers.
const upstreams = { L1_RPC_URL: e2eUpstream('l1'), BASE_RPC_URL: e2eUpstream('base') }
clearProductionEnv()
Object.assign(process.env, upstreams)
const dir = mkdtempSync(join(tmpdir(), 'mamoru-e2e-l1-userop-'))
function fork(env: 'L1_RPC_URL' | 'BASE_RPC_URL', chainId: number) {
  // Newest block, not the day's pin: userOps expire by the block clock against the wall clock (otto/mamoru#650).
  const proxy = startForkProxy(env, { newest: true, chainId })
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
  const port = probe.port as number
  probe.stop(true)
  const argv = ['--fork-url', proxy.url, '--no-storage-caching', '--chain-id', String(chainId), '--host', '127.0.0.1', '--port', String(port), '--no-request-size-limit']
  if (chainId === 1) argv.push('--block-base-fee-per-gas', String(FORK_BASE_FEE_WEI))
  assertNoKeyInArgv(argv, ['L1_RPC_URL', 'BASE_RPC_URL'])
  const log = Bun.file(join(dir, `anvil-${chainId}.log`))
  const anvil = Bun.spawn([anvilBinary(), ...argv], { stdout: log, stderr: log, env: sanitizedEnv() })
  return { proxy, anvil, url: `http://127.0.0.1:${port}/` }
}
async function ready(lab: Lab) {
  for (let i = 0; ; i++) {
    try {
      await lab.client.getBlockNumber()
      return
    } catch {
      if (i > 300) throw new Error('anvil did not start')
      await Bun.sleep(100)
    }
  }
}
const eth = fork('L1_RPC_URL', 1)
const baseFork = fork('BASE_RPC_URL', 8453)
const proxy = eth.proxy
const anvilUrl = eth.url
const bundlers: LiveBundler[] = []
try {
  const lab = new Lab(anvilUrl, 1)
  const baseLab = new Lab(baseFork.url, 8453)
  await ready(lab)
  await ready(baseLab)
  const l1 = createPublicClient({ transport: http(anvilUrl) })
  check((await l1.getChainId()) === 1, 'fork keeps chain id 1')
  // The fork's fees: from its first mined block on, its base fee is FORK_BASE_FEE_WEI (or lower, as EIP-1559 lowers it
  // over empty blocks), whatever mainnet's is now (read from the upstream). The forked block itself keeps mainnet's, so
  // one block is mined first: from here on no fee read (eth_gasPrice, the head's baseFeePerGas) sees mainnet's.
  const upstream = createPublicClient({ transport: http(proxy.url) })
  const mainnetBlock = await upstream.getBlock()
  await lab.rpc('evm_mine', [])
  const head = await l1.getBlock()
  const forkGasPrice = await l1.getGasPrice()
  console.log(`  mainnet at block ${mainnetBlock.number}: base fee ${mainnetBlock.baseFeePerGas} wei; fork head ${head.number}: base fee ${head.baseFeePerGas} wei, gas price ${forkGasPrice} wei`)
  check(head.baseFeePerGas! <= FORK_BASE_FEE_WEI && forkGasPrice <= FORK_BASE_FEE_WEI + 1_000_000_000n, `fork base fee pinned at ${FORK_BASE_FEE_WEI} wei (head ${head.baseFeePerGas}, gas price ${forkGasPrice}), not mainnet's (otto/mamoru#511)`)

  // The real Pimlico paymaster: code, EntryPoint deposit, and a dev signer written into signers[].
  const pm = PIMLICO_ERC20_PAYMASTER_V07
  check(((await l1.getCode({ address: pm })) ?? '0x').length > 2, `Pimlico ERC-20 paymaster v0.7 has code at ${pm}`)
  const pmDeposit = await l1.readContract({ address: address('EntryPointV07', baseRegistry), abi: entryPointV07Abi, functionName: 'balanceOf', args: [pm] })
  console.log(`  its EntryPoint v0.7 deposit: ${Number(pmDeposit) / 1e18} ETH`)
  let slot = -1
  for (let i = 0; i < 64 && slot < 0; i++) {
    const key = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [PM_SIGNER.address, BigInt(i)]))
    await lab.rpc('anvil_setStorageAt', [pm, key, numberToHex(1, { size: 32 })])
    if (await l1.readContract({ address: pm, abi: pmAbi, functionName: 'signers', args: [PM_SIGNER.address] })) slot = i
    else await lab.rpc('anvil_setStorageAt', [pm, key, numberToHex(0, { size: 32 })])
  }
  check(slot >= 0, `dev signer added to the paymaster's signers (mapping slot ${slot})`)

  const [, answer] = await l1.readContract({ address: CHAINLINK_ETH_USD, abi: chainlinkAbi, functionName: 'latestRoundData' })
  // USDC base units per 1e18 wei: answer has 8 decimals, USDC 6.
  const rate = answer / 100n
  console.log(`  ETH/USD (Chainlink) ${Number(answer) / 1e8}: rate ${rate} USDC units per ETH`)

  /** The same ERC-20-mode paymasterData Pimlico's service returns, signed by the dev signer. */
  type Tamper = { recipient?: Address; rateUp?: bigint }
  class ForkPimlico implements Erc20Paymaster {
    readonly name = 'fork-pimlico'
    tamper: Tamper = {}
    readonly quoted: GasPrice = { paymaster: pm, token: L1_USDC, exchangeRate: rate, postOpGas: 60_000n }
    private config(sig: Hex, until = Math.floor(Date.now() / 1000) + 3600): Hex {
      const t = this.tamper
      const flags = t.recipient ? 0x02 : 0x00
      return concat([
        numberToHex((1 << 1) | 1, { size: 1 }), // ERC-20 mode, any bundler
        numberToHex(flags, { size: 1 }),
        numberToHex(until, { size: 6 }),
        numberToHex(0, { size: 6 }),
        L1_USDC,
        numberToHex(this.quoted.postOpGas, { size: 16 }),
        numberToHex(rate + (t.rateUp ?? 0n), { size: 32 }),
        numberToHex(40_000n, { size: 16 }),
        TREASURY,
        ...(t.recipient ? [t.recipient] : []),
        sig,
      ])
    }
    private fields(data: Hex): PaymasterFields {
      return { paymaster: pm, paymasterVerificationGasLimit: 60_000n, paymasterPostOpGasLimit: 70_000n, paymasterData: data }
    }
    async quote() {
      return this.quoted
    }
    async stub(_op: UserOperation<'0.7'>) {
      return this.fields(this.config(`0x${'11'.repeat(65)}`))
    }
    async data(op: UserOperation<'0.7'>) {
      // One expiry for what is signed and what is sent: a second may pass between the two.
      const until = Math.floor(Date.now() / 1000) + 3600
      const draft = { ...op, ...this.fields(this.config(`0x${'11'.repeat(65)}`, until)) }
      const hash = await l1.readContract({ address: pm, abi: pmAbi, functionName: 'getHash', args: [1, toPackedUserOperation(draft)] })
      const sig = await PM_SIGNER.signMessage({ message: { raw: hash } })
      return this.fields(this.config(sig, until))
    }
    check(f: PaymasterFields, q: GasPrice) {
      checkPimlicoErc20(f, q, L1_USDC)
    }
  }
  const forkPm = new ForkPimlico()

  // The operator's relayer on Ethereum: a fresh key with 0.05 ETH. It fronts handleOps through the bridge-out guard of
  // whichever BridgeOut is sending.
  const l1Relayer = new Relayer(L1_RELAYER_KEY, l1, anvilUrl, 1)
  await lab.setBalance(l1Relayer.address, 50_000_000_000_000_000n)
  let guard: ReturnType<BridgeOut['bundlerGuard']> | null = null
  const ownBundler = () => {
    const b = startLiveBundler(l1, l1Relayer, 1, {
      handleOpsGas: L1_HANDLE_OPS_GAS,
      label: 'l1-bundler',
      guard: { before: (k, g) => guard!.before(k, g), sending: (k, w, g) => guard!.sending(k, w, g), sent: (k, h, n) => guard?.sent(k, h, n), after: (k, c, r) => guard?.after(k, c, r), failed: (k, signed) => guard?.failed(k, signed) },
    })
    bundlers.push(b)
    return b
  }
  const bundler = ownBundler()
  const l1Bundler = new L1Bundler(bundler.url, fetch, L1_BUNDLER_TIMEOUT_MS)

  // Base fork: the operator's Base relayer (a dev account) and a fork attester in MessageTransmitterV2.
  const baseClient = createPublicClient({ transport: http(baseFork.url) })
  const baseRelayer = new Relayer(BASE_RELAYER_KEY, baseClient, baseFork.url, 8453)
  await baseLab.setBalance(baseRelayer.address, 10n ** 18n)
  const manager = await baseClient.readContract({ address: MESSAGE_TRANSMITTER_V2, abi: attestableAbi, functionName: 'attesterManager' })
  await baseLab.setBalance(manager, 10n ** 18n)
  const en = await baseLab.sendAs(manager, MESSAGE_TRANSMITTER_V2, encodeFunctionData({ abi: attestableAbi, functionName: 'enableAttester', args: [ATTESTER.address] }))
  const th = await baseLab.sendAs(manager, MESSAGE_TRANSMITTER_V2, encodeFunctionData({ abi: attestableAbi, functionName: 'setSignatureThreshold', args: [1n] }))
  check(en.ok && th.ok, 'Base fork: a dev attester enabled in MessageTransmitterV2, threshold 1')

  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
  const newAccount = (tag: string): AccountContext => {
    const saltNonce = BigInt(Date.now()) * 1000n + BigInt(randomBytes(1)[0]!)
    return {
      accountKey: `e2e-${tag}-${saltNonce}`,
      chainId: 8453,
      address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
      owners,
      saltNonce: saltNonce.toString(),
      passkey: { credentialId: 'e2e', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
    }
  }
  const usdcAt = (a: Address) => l1.readContract({ address: L1_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [a] })
  const fund = async (to: Address, amount: bigint) => {
    await fundUsdc(lab, L1_USDC, to, amount)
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
  /** A signature of `challenge`, presented for `prepareId`. */
  function browserSignChallenge(challenge: Hex, prepareId: string): OwnerSignature {
    return browserSign({ safeTxHash: challenge, prepareId })
  }
  function browserSign(t: Pick<OwnerTxToSign, 'safeTxHash' | 'prepareId'>, by: SoftwarePasskey = passkey): OwnerSignature {
    const a = by.assert(t.safeTxHash)
    const s = randomBytes(1)[0]! & 1 ? P256_N - a.s : a.s
    return {
      prepareId: t.prepareId,
      authenticatorData: Buffer.from(a.authenticatorData.slice(2), 'hex').toString('base64url'),
      clientDataJSON: Buffer.from(a.clientDataJSON).toString('base64url'),
      signature: Buffer.from(der(a.r, s)).toString('base64url'),
    }
  }
  /** Gas of each phase of the bundle, from anvil's call tracer: deploy, account validation, paymaster, execution, postOp. */
  type Frame = { to?: string; input?: string; gasUsed?: string; calls?: Frame[] }
  const phases = async (tx: Hex) => {
    const t = await lab.rpc<Frame>('debug_traceTransaction', [tx, { tracer: 'callTracer' }])
    const names: Record<string, string> = { '0x570e1a36': 'createSender (deploy)', '0x19822f7c': 'validateUserOp (account)', '0x52b7512c': 'validatePaymasterUserOp', '0x0042dc53': 'innerHandleOp (execution + postOp)' }
    const out: string[] = []
    const walk = (f: Frame, depth: number) => {
      const sel = f.input?.slice(0, 10) ?? ''
      if (names[sel]) out.push(`${names[sel]} ${BigInt(f.gasUsed ?? '0x0')}`)
      if (depth < 3) for (const c of f.calls ?? []) walk(c, depth + 1)
    }
    walk(t, 0)
    console.log(`  phases: ${out.join(', ')}`)
  }
  const opEvent = async (hash: Hex) => {
    const r = await l1Bundler.receipt(hash)
    if (!r) return null
    const tx = await l1.getTransactionReceipt({ hash: r.txHash })
    return { tx, mine: userOpLogs(tx, hash)! }
  }

  let statusAnswer = { status: 'pending' } as { status: string; fillTx?: string }
  let attestation: { message: Hex; attestation: Hex } | null = null
  const fetcher: Fetch = (url, init) => {
    if (url.includes('/deposit/status')) return Promise.resolve(Response.json(statusAnswer))
    if (url.includes('/v2/messages/')) return Promise.resolve(attestation ? Response.json({ messages: [{ status: 'complete', ...attestation }] }) : Response.json({ error: 'Message not found' }, { status: 404 }))
    return fetch(url, init)
  }
  /** otto/mamoru#613: the home's owners, which BridgeOut asks for while the Safe on Ethereum is not deployed: the creation ones here. */
  const withHome = (b: BridgeOut) => {
    b.homeOwnersNow = async (c) => c.owners as Address[]
    return b
  }
  /** A BridgeOut on the operator's own bundler; with `minter`, CCTP is offered and minted on the Base fork. */
  let flag = true
  const make = (o: { now?: () => number; minter?: boolean; bundlerUrl?: string; stateDir?: string; noPaymaster?: boolean } = {}) => {
    const aa = o.noPaymaster ? null : { bundler: o.bundlerUrl ? new L1Bundler(o.bundlerUrl, fetch, L1_BUNDLER_TIMEOUT_MS) : l1Bundler, paymaster: forkPm }
    const b = withHome(new BridgeOut(l1, l1Relayer, o.stateDir ?? dir, fetcher, o.now ?? Date.now, undefined, () => flag, aa, o.minter ? { client: baseClient, relayer: baseRelayer } : null))
    guard = b.bundlerGuard()
    return b
  }
  const bo = make()

  // ---- 1. Across through the real BridgeOut: the #117 case -------------------------------------------------------
  const ctx = newAccount('across')
  const safe = ctx.address
  await fund(safe, AMOUNT)
  check(((await l1.getCode({ address: safe })) ?? '0x') === '0x' && (await l1.getBalance({ address: safe })) === 0n, 'account not deployed on Ethereum and holds no ETH')

  const p0 = await bo.prepare(ctx)
  const cap = BigInt(p0.route.gasUsdc ?? '0')
  check(p0.chainId === 1 && cap > 0n && BigInt(p0.route.outputUsdc) + BigInt(p0.route.feeUsdc) === AMOUNT - cap, `prepare: ${p0.summary.join(' | ')}`)
  const sentBefore = await l1.getTransactionCount({ address: l1Relayer.address })
  check((await code(bo.submit(ctx, browserSign(p0, new SoftwarePasskey(PASSKEY_SCALARS.a2))))) === 'BAD_SIGNATURE', 'another passkey: BAD_SIGNATURE, nothing reaches the bundler')
  check((await l1.getTransactionCount({ address: l1Relayer.address })) === sentBefore, 'the relayer sent nothing for the refused signature')

  // Gate = action (coordinator review): the /ops flag is checked again at submit, and a signature binds to the exact
  // prepared userOp: one made for another prepare of the same account is refused.
  const pa = await bo.prepare(ctx)
  flag = false
  check((await code(bo.submit(ctx, browserSign(pa)))) === 'BRIDGE_OFF', 'userOp path: flag turned off after prepare: BRIDGE_OFF')
  flag = true
  // A second later the SafeOp differs (validUntil); two prepares from the same state in the same second are the
  // same userOp, so the same signature is rightly valid for both.
  await Bun.sleep(1_100)
  const pb = await bo.prepare(ctx)
  check(pb.safeTxHash !== pa.safeTxHash, 'two prepares a second apart: different SafeOp hashes')
  check((await code(bo.submit(ctx, browserSignChallenge(pa.safeTxHash, pb.prepareId)))) === 'BAD_SIGNATURE', 'a signature over another prepare\'s userOp: BAD_SIGNATURE')
  check((await l1.getTransactionCount({ address: l1Relayer.address })) === sentBefore, 'the relayer sent nothing for either')
  // The relayer path (#72, no paymaster): the same flag check at submit.
  const rp0 = withHome(new BridgeOut(l1, l1Relayer, mkdtempSync(join(tmpdir(), 'mamoru-e2e-relayer-')), fetcher, Date.now, undefined, () => flag))
  const rpp = await rp0.prepare(ctx)
  flag = false
  check((await code(rp0.submit(ctx, browserSign(rpp)))) === 'BRIDGE_OFF', 'relayer path: flag turned off after prepare: BRIDGE_OFF')
  flag = true
  check((await l1.getTransactionCount({ address: l1Relayer.address })) === sentBefore && ((await l1.getCode({ address: safe })) ?? '0x') === '0x', 'relayer path: nothing deployed, nothing sent')
  guard = bo.bundlerGuard()

  // A paymaster that names a recipient, or charges above its quote, never reaches the owner.
  forkPm.tamper = { recipient: '0x000000000000000000000000000000000000dEaD' }
  check((await code(bo.prepare(ctx))) === 'BRIDGE_GAS_UNAVAILABLE', 'paymaster data with a recipient: refused before signing')
  forkPm.tamper = { rateUp: rate / 10n }
  check((await code(bo.prepare(ctx))) === 'BRIDGE_GAS_UNAVAILABLE', 'paymaster rate 10% above its quote: refused before signing')
  forkPm.tamper = {}

  const p1 = await bo.prepare(ctx)
  const cap1 = BigInt(p1.route.gasUsdc!)
  const poolBefore = await usdcAt(ACROSS_SPOKE_POOL)
  const treasuryBefore = await usdcAt(TREASURY)
  const relayerBefore = await l1.getBalance({ address: l1Relayer.address })
  const pmDepositBefore = await l1.readContract({ address: address('EntryPointV07', baseRegistry), abi: entryPointV07Abi, functionName: 'balanceOf', args: [pm] })
  const done = await bo.submit(ctx, browserSign(p1))
  const relayerAfter = await l1.getBalance({ address: l1Relayer.address })
  const pmDepositAfter = await l1.readContract({ address: address('EntryPointV07', baseRegistry), abi: entryPointV07Abi, functionName: 'balanceOf', args: [pm] })
  const r = done.route!
  check(r.state === 'deposited' && !!r.userOpHash && !!r.depositId && !r.deployTx, `submit: ${r.state}, deposit id ${r.depositId}, userOp ${r.userOpHash?.slice(0, 18)}…`)
  check(((await l1.getCode({ address: safe })) ?? '0x').length > 2, 'the userOp deployed the account at the same address')
  const ev = (await opEvent(r.userOpHash!))!
  const paid = (await usdcAt(TREASURY)) - treasuryBefore
  const amount1 = BigInt(r.amountUsdc)
  check(ev.mine.success && getAddressEq(ev.mine.paymaster, pm), 'UserOperationEvent: success, paid by the Pimlico paymaster')
  check((await usdcAt(ACROSS_SPOKE_POOL)) - poolBefore === amount1 && amount1 === AMOUNT - cap1, `SpokePool got ${fmt(amount1)} USDC (balance minus the gas cap ${fmt(cap1)})`)
  check(paid > 0n && paid <= cap1 && BigInt(r.gasUsdc ?? '-1') === paid, `gas paid in USDC: ${fmt(paid)} (cap ${fmt(cap1)}), recorded on the route`)
  check((await usdcAt(safe)) === cap1 - paid, `left at the address on Ethereum: ${fmt(cap1 - paid)} USDC (unused gas cap)`)
  const leftAllowance = await l1.readContract({ address: L1_USDC, abi: erc20Abi, functionName: 'allowance', args: [safe, pm] })
  check(leftAllowance === cap1 - paid, `paymaster allowance left: ${fmt(leftAllowance)} USDC, bounded by the cap`)
  check((await l1.readContract({ address: L1_USDC, abi: erc20Abi, functionName: 'allowance', args: [safe, ACROSS_SPOKE_POOL] })) === 0n, 'no SpokePool allowance left')
  check((await l1.getBalance({ address: safe })) === 0n, 'the account still holds no ETH')
  const deployGasUsed = ev.mine.actualGasUsed
  const deployTxGas = ev.tx.gasUsed
  const effective = ev.tx.effectiveGasPrice
  console.log(`  deploy+bridge userOp: actualGasUsed ${deployGasUsed} (bundle tx gasUsed ${deployTxGas}), fork gas price ${effective} wei, actualGasCost ${ev.mine.actualGasCost} wei`)
  const txCost = deployTxGas * effective
  const net = relayerAfter - relayerBefore
  check(ev.tx.from.toLowerCase() === l1Relayer.address.toLowerCase() && net === ev.mine.actualGasCost - txCost, `operator's relayer bundled it: paid ${txCost} wei, refunded ${ev.mine.actualGasCost} wei by the EntryPoint, net ${net >= 0n ? '+' : ''}${net} wei`)
  check(pmDepositBefore - pmDepositAfter === ev.mine.actualGasCost, `the refund came out of the paymaster's EntryPoint deposit (${pmDepositBefore - pmDepositAfter} wei)`)
  const spent = JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8')).spent
  check(BigInt(spent.wei) === (txCost > ev.mine.actualGasCost ? txCost - ev.mine.actualGasCost : 0n), `bridge-out budget charged only the unrefunded part: ${spent.wei} wei`)
  await phases(ev.tx.transactionHash)
  // ERC-7562 STO-022: during deployment, an unstaked factory may not touch storage associated with the account in
  // other contracts. Which contracts outside the account had storage written by this bundle (the execution phase only
  // writes USDC and the SpokePool):
  const diff = await lab.rpc<{ post: Record<string, { storage?: Record<string, string> }> }>('debug_traceTransaction', [ev.tx.transactionHash, { tracer: 'prestateTracer', tracerConfig: { diffMode: true } }])
  const named: Record<string, string> = Object.fromEntries((['Safe7579', 'ModuleRegistry', 'SmartSession', 'SafeWebAuthnSharedSigner', 'EntryPointV07'] as const).flatMap((n) => { try { return [[address(n, baseRegistry).toLowerCase(), n]] } catch { return [] } }))
  const touched = Object.entries(diff.post).filter(([a, v]) => v.storage && Object.keys(v.storage).length > 0).map(([a, v]) => `${named[a.toLowerCase()] ?? a}(${Object.keys(v.storage!).length})`)
  console.log(`  storage written by the bundle: ${touched.join(', ')}`)

  // Restart with the outcome lost: the userOp hash and the bundler's receipt decide, no log scan.
  const file = join(dir, 'bridge-out.json')
  const j = JSON.parse(readFileSync(file, 'utf8'))
  const realId = j.routes[ctx.accountKey].depositId
  j.routes[ctx.accountKey] = { ...j.routes[ctx.accountKey], state: 'unconfirmed', depositId: undefined, at: new Date(Date.now() - 20 * 60_000).toISOString() }
  writeFileSync(file, JSON.stringify(j))
  // A restarted operator: a new bundler that remembers nothing; the bundle hash on the route decides.
  const forgetful = ownBundler()
  check((await new L1Bundler(forgetful.url).receipt(r.userOpHash!)) === null, 'a restarted bundler has no receipt for it')
  const recon = await make({ bundlerUrl: forgetful.url }).status(ctx)
  check(recon.route?.state === 'deposited' && recon.route.depositId === realId, `unconfirmed resolved after a restart from the stored bundle hash: deposited, id ${recon.route?.depositId}`)
  // Even without the bundle hash (a lost journal write): the account's EntryPoint nonce is spent, so the
  // UserOperationEvent for this userOpHash is looked up by its indexed topic.
  const j2 = JSON.parse(readFileSync(file, 'utf8'))
  j2.routes[ctx.accountKey] = { ...j2.routes[ctx.accountKey], state: 'unconfirmed', depositId: undefined, userOpTx: undefined, l1Tx: undefined, at: new Date(Date.now() - 20 * 60_000).toISOString() }
  writeFileSync(file, JSON.stringify(j2))
  const recon2 = await make({ bundlerUrl: forgetful.url }).status(ctx)
  check(recon2.route?.state === 'deposited' && recon2.route.depositId === realId && !!recon2.route.l1Tx, `no hash anywhere, nonce spent: found by the userOp's event, deposited, id ${recon2.route?.depositId}`)
  // Liveness without fail-open: an unconfirmed route whose nonce was spent stays blocking whatever its age.
  const j3 = JSON.parse(readFileSync(file, 'utf8'))
  const keep = j3.routes[ctx.accountKey]
  j3.routes[ctx.accountKey] = { ...keep, state: 'unconfirmed', userOpHash: `0x${'ee'.repeat(32)}`, userOpTx: undefined, depositId: undefined, safeNonce: '0', at: new Date(Date.now() - 60 * 60_000).toISOString() }
  writeFileSync(file, JSON.stringify(j3))
  await fund(safe, 30_000_000n)
  check((await code(make().prepare(ctx))) === 'BRIDGE_IN_PROGRESS', 'unconfirmed for an hour but its nonce is spent: still blocking (no unblock on time alone)')
  writeFileSync(file, JSON.stringify({ ...j3, routes: { ...j3.routes, [ctx.accountKey]: keep } }))
  statusAnswer = { status: 'filled', fillTx: `0x${'ab'.repeat(32)}` }
  const after = await make().status(ctx)
  check(after.route?.state === 'filled', 'status follows Across: filled on Base')

  // Second move on the now deployed account: no initCode, and a balance change after the prepare is refused.
  const bo2 = make()
  await fund(safe, 100_000_000n)
  const p3 = await bo2.prepare(ctx)
  await fund(safe, 1_000_000n)
  check((await code(bo2.submit(ctx, browserSign(p3)))) === 'BRIDGE_STALE', 'balance changed after prepare: BRIDGE_STALE')
  const p4 = await bo2.prepare(ctx)
  const second = await bo2.submit(ctx, browserSign(p4))
  const ev2 = (await opEvent(second.route!.userOpHash!))!
  check(second.route?.state === 'deposited', `second move on the deployed account: deposited, actualGasUsed ${ev2.mine.actualGasUsed}, gas ${fmt(BigInt(second.route?.gasUsdc ?? '0'))} USDC`)
  await phases(ev2.tx.transactionHash)

  // A bundler refusal in validation, with no receipt: failed, nothing moved. A refusal that may follow admission
  // ("already known"): unconfirmed, never failed.
  class Refusing extends L1Bundler {
    constructor(private readonly code: number, private readonly detail: string) {
      super(bundler!.url)
    }
    override async send(): Promise<Hex> {
      throw new RpcRefused('eth_sendUserOperation', this.code, this.detail)
    }
  }
  for (const [rc, detail, want] of [[-32500, 'AA23 reverted', 'BRIDGE_FAILED'], [-32602, 'already known', 'unconfirmed'], [-32500, 'AA25 invalid account nonce', 'unconfirmed']] as const) {
    const rctx = newAccount(`refused${-rc}`)
    await fund(rctx.address, 100_000_000n)
    const rbo = withHome(new BridgeOut(l1, l1Relayer, mkdtempSync(join(tmpdir(), 'mamoru-e2e-refused-')), fetcher, Date.now, undefined, () => true, { bundler: new Refusing(rc, detail), paymaster: forkPm }))
    const rp = await rbo.prepare(rctx)
    const got = await rbo.submit(rctx, browserSign(rp)).then((v) => v.route?.state ?? 'none', (e) => (e instanceof HttpError ? e.code : 'unexpected'))
    check(got === want && (await usdcAt(rctx.address)) === 100_000_000n, `bundler error ${rc} "${detail}": ${got}, USDC untouched`)
  }

  // Unconfirmed with its nonce unspent: blocking while young; after UNCONFIRMED_GIVEUP_MS the chain proves it did
  // not run, so a new move may start (it signs the same nonce: at most one of the two can run).
  const uctx = newAccount('unblock')
  await fund(uctx.address, 100_000_000n)
  const uj = JSON.parse(readFileSync(file, 'utf8'))
  const stuck = (ageMin: number) => ({ id: 'x', safe: uctx.address, safeNonce: '0', fromBlock: '0', state: 'unconfirmed', amountUsdc: '1', outputUsdc: '1', userOpHash: `0x${'dd'.repeat(32)}`, at: new Date(Date.now() - ageMin * 60_000).toISOString() })
  writeFileSync(file, JSON.stringify({ ...uj, routes: { ...uj.routes, [uctx.accountKey]: stuck(1) } }))
  check((await code(make().prepare(uctx))) === 'BRIDGE_IN_PROGRESS', 'unconfirmed, nonce unspent, 1 minute old: blocking')
  writeFileSync(file, JSON.stringify({ ...uj, routes: { ...uj.routes, [uctx.accountKey]: stuck(20) } }))
  check((await code(make().prepare(uctx))) === 'ok', 'unconfirmed, nonce unspent, 20 minutes old: the chain proves it did not run, a new move may start')

  // otto/mamoru#613: another passkey of the account approves. Its proxy has no code on Ethereum and neither has the Safe:
  // the signed userOp is simulated with the proxy created, then createSigner is paid, then the bundler gets it.
  {
    const k2 = new SoftwarePasskey(PASSKEY_SCALARS.a2)
    const proxy = passkeyOwner(k2.x, k2.y).address
    const saltNonce = BigInt(Date.now()) * 1000n + 613n
    const both = [owners[0]!, proxy]
    const kctx: AccountContext = { ...newAccount('second'), owners: both, saltNonce: saltNonce.toString(), address: counterfactualAddress(accountSetup(both, saltNonce, webAuthnSigner(passkey.x, passkey.y))) }
    const byK2: AccountContext = { ...kctx, approver: { x: toHex(k2.x, { size: 32 }), y: toHex(k2.y, { size: 32 }) } }
    await fund(kctx.address, AMOUNT)
    const kdir = mkdtempSync(join(tmpdir(), 'mamoru-e2e-second-'))
    const second = () => {
      const b = make({ stateDir: kdir })
      b.approverOf = (c) => ({ creation: passkey, key: c.approver ? { x: BigInt(c.approver.x), y: BigInt(c.approver.y) } : passkey })
      return b
    }
    let kbo = second()
    const sentTxs = () => l1.getTransactionCount({ address: l1Relayer.address })
    const hasCode = async (a: Address) => ((await l1.getCode({ address: a })) ?? '0x') !== '0x'
    check(!(await hasCode(proxy)) && !(await hasCode(kctx.address)), 'second passkey: neither its proxy nor the account has code on Ethereum')
    const txs0 = await sentTxs()
    check((await code(kbo.submit(byK2, browserSign(await kbo.prepare(byK2))))) === 'BAD_SIGNATURE', 'second passkey named, first one signs: BAD_SIGNATURE')
    // The paymaster stops accepting its signer between the prepare and the submit: handleOps would revert.
    const signerSlot = keccak256(encodeAbiParameters([{ type: 'address' }, { type: 'uint256' }], [PM_SIGNER.address, BigInt(slot)]))
    const doomed = await kbo.prepare(byK2)
    await lab.rpc('anvil_setStorageAt', [pm, signerSlot, numberToHex(0, { size: 32 })])
    check((await code(kbo.submit(byK2, browserSign(doomed, k2)))) === 'BRIDGE_SIMULATION', 'a userOp the EntryPoint would refuse: BRIDGE_SIMULATION')
    await lab.rpc('anvil_setStorageAt', [pm, signerSlot, numberToHex(1, { size: 32 })])
    check((await sentTxs()) === txs0 && !(await hasCode(proxy)), 'nothing was paid for either: no proxy created, the relayer sent nothing')
    const verify = async (tx: Hex) => {
      // The limit covers the account's creation too.
      const top = await lab.rpc<Frame>('debug_traceTransaction', [tx, { tracer: 'callTracer' }])
      const find = (x: Frame, sel: string): string | undefined => (x.input?.startsWith(sel) ? x.gasUsed : x.calls?.map((c) => find(c, sel)).find(Boolean))
      const [made, checked] = ['0x570e1a36', '0x19822f7c'].map((sel) => BigInt(find(top, sel) ?? '0x0')) as [bigint, bigint]
      return checked && made + checked
    }
    const limit = (id: string) => (kbo as unknown as { prepared: Map<string, { userOp: { op: UserOperation<'0.7'> } }> }).prepared.get(id)!.userOp.op.verificationGasLimit
    const kp = await kbo.prepare(byK2)
    const limit1 = limit(kp.prepareId)
    const k = await kbo.submit(byK2, browserSign(kp, k2))
    check(k.route?.state === 'deposited' && (await sentTxs()) - txs0 === 2 && (await hasCode(proxy)) && (await hasCode(kctx.address)), `second passkey, everything still to create: ${k.route?.state}, two transactions (createSigner, handleOps)`)
    const used1 = await verify((await opEvent(k.route!.userOpHash!))!.tx.transactionHash)
    // The first one is filled on Base; the account is free for the next.
    kbo = second()
    check((await kbo.status(kctx)).route?.state === 'filled', 'second passkey: the first move is filled')
    await fund(kctx.address, AMOUNT)
    const kp2 = await kbo.prepare(byK2)
    const limit2 = limit(kp2.prepareId)
    const kk = await kbo.submit(byK2, browserSign(kp2, k2))
    check(kk.route?.state === 'deposited' && (await sentTxs()) - txs0 === 3, `second passkey again: ${kk.route?.state}, one transaction`)
    const used2 = await verify((await opEvent(kk.route!.userOpHash!))!.tx.transactionHash)
    check(used1 > 0n && used1 < limit1 && used2 > 0n && used2 < limit2, `verification by the proxy: ${used1} of ${limit1} gas with the account created in it, ${used2} of ${limit2} after`)
    guard = bo.bundlerGuard()
  }

  // One account's move in flight does not queue another account behind it: BRIDGE_BUSY, its approval kept.
  const b1 = newAccount('busy1')
  const b2 = newAccount('busy2')
  await fund(b1.address, 100_000_000n)
  await fund(b2.address, 100_000_000n)
  // A bundler that takes 4 s, like an Ethereum block or two.
  class Slow extends L1Bundler {
    override async send(op: Parameters<L1Bundler['send']>[0]): Promise<Hex> {
      await Bun.sleep(4_000)
      return super.send(op)
    }
  }
  const bbo = withHome(new BridgeOut(l1, l1Relayer, mkdtempSync(join(tmpdir(), 'mamoru-e2e-busy-')), fetcher, Date.now, undefined, () => true, { bundler: new Slow(bundler.url, fetch, L1_BUNDLER_TIMEOUT_MS), paymaster: forkPm }))
  guard = bbo.bundlerGuard()
  const [q1, q2] = [await bbo.prepare(b1), await bbo.prepare(b2)]
  const first = bbo.submit(b1, browserSign(q1))
  await Bun.sleep(1_500)
  const busy = await code(bbo.submit(b2, browserSign(q2)))
  check(busy === 'BRIDGE_BUSY', `a second account while a move is being sent: ${busy}`)
  check((await first).route?.state === 'deposited', 'the first move went through')
  check((await bbo.submit(b2, browserSign(q2))).route?.state === 'deposited', 'the second account\'s same approval, sent again after: deposited')

  // The client gives up while the operator's bundler still holds the userOp (here: its relayer takes 3 s to send).
  // Nothing is released by the client's timeout: another account's submit is BRIDGE_BUSY until the bundle has an
  // outcome, the reservation is keyed by the userOp and settled from the receipt, and the route resolves by its hash.
  {
    const slowRelayer = { address: l1Relayer.address, send: async (...a: Parameters<Relayer['send']>) => (await Bun.sleep(3_000), l1Relayer.send(...a)) }
    let tguard: ReturnType<BridgeOut['bundlerGuard']> | null = null
    const slow = startLiveBundler(l1, slowRelayer, 1, {
      handleOpsGas: L1_HANDLE_OPS_GAS,
      label: 'slow-bundler',
      guard: { before: (k, g) => tguard!.before(k, g), sending: (k, w, g) => tguard!.sending(k, w, g), sent: (k, h, n) => tguard?.sent(k, h, n), after: (k, c, r) => tguard?.after(k, c, r), failed: (k, signed) => tguard?.failed(k, signed) },
    })
    bundlers.push(slow)
    const tdir = mkdtempSync(join(tmpdir(), 'mamoru-e2e-timeout-'))
    const tbo = withHome(new BridgeOut(l1, l1Relayer, tdir, fetcher, Date.now, undefined, () => true, { bundler: new L1Bundler(slow.url, fetch, 1_000), paymaster: forkPm }))
    tguard = tbo.bundlerGuard()
    const t1 = newAccount('timeout1')
    const t2 = newAccount('timeout2')
    await fund(t1.address, 100_000_000n)
    await fund(t2.address, 100_000_000n)
    const [tp1, tp2] = [await tbo.prepare(t1), await tbo.prepare(t2)]
    const first = await tbo.submit(t1, browserSign(tp1))
    check(first.route?.state === 'unconfirmed', `client timed out after 1 s: ${first.route?.state}`)
    const tj = () => JSON.parse(readFileSync(join(tdir, 'bridge-out.json'), 'utf8'))
    check((await code(tbo.submit(t2, browserSign(tp2)))) === 'BRIDGE_BUSY', 'while the bundler still holds the first userOp: another account gets BRIDGE_BUSY')
    check(Object.keys(tj().reservations ?? {}).length === 1, 'one reservation, keyed by the first userOp, held while the bundler works')
    for (let i = 0; i < 60 && Object.keys(tj().reservations ?? {}).length > 0; i++) await Bun.sleep(250)
    check(Object.keys(tj().reservations ?? {}).length === 0 && BigInt(tj().spent.wei) === 0n, 'bundle included: reservation settled from the receipt, refunded, nothing spent')
    await Bun.sleep(11_000)
    const late = await tbo.status(t1)
    check(['deposited', 'filled'].includes(String(late.route?.state)) && !!late.route?.depositId, `the timed-out move resolves by its stored bundle hash: ${late.route?.state}, deposit id ${late.route?.depositId}`)
    const tp2b = await tbo.prepare(t2)
    const second = await tbo.submit(t2, browserSign(tp2b)).catch((e) => ({ route: { state: e instanceof HttpError ? e.code : 'error' } }))
    check(['unconfirmed', 'deposited'].includes(String(second.route?.state)), `then the other account goes through: ${second.route?.state}`)
    for (let i = 0; i < 60 && Object.keys(tj().reservations ?? {}).length > 0; i++) await Bun.sleep(250)
    check(Object.keys(tj().reservations ?? {}).length === 0, 'its reservation settled too')
  }

  // ---- 2. CCTP V2 through BridgeOut: chosen by output, burned on Ethereum, minted on Base by the operator ---------
  const cctx = newAccount('cctp')
  const csafe = cctx.address
  await fund(csafe, AMOUNT)
  let clock = Date.now()
  const cbo = make({ now: () => clock, minter: true, stateDir: mkdtempSync(join(tmpdir(), 'mamoru-e2e-cctp-')) })
  const cp = await cbo.prepare(cctx)
  const across = await fetch(`https://app.across.to/api/suggested-fees?inputToken=${L1_USDC}&outputToken=0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913&originChainId=1&destinationChainId=8453&amount=${AMOUNT - BigInt(cp.route.gasUsdc!)}`).then((x) => x.json() as Promise<{ outputAmount: string }>)
  check(cp.route.bridge === 'cctp' && BigInt(cp.route.outputUsdc) >= BigInt(across.outputAmount), `route picked by output: CCTP ${fmt(BigInt(cp.route.outputUsdc))} vs Across ${fmt(BigInt(across.outputAmount))} USDC — ${cp.summary[2]}`)
  const supplyBefore = await l1.readContract({ address: L1_USDC, abi: supplyAbi, functionName: 'totalSupply' })
  const cdone = await cbo.submit(cctx, browserSign(cp))
  const cr = cdone.route!
  const supplyAfter = await l1.readContract({ address: L1_USDC, abi: supplyAbi, functionName: 'totalSupply' })
  check(cr.state === 'deposited' && cr.bridge === 'cctp' && supplyBefore - supplyAfter === BigInt(cr.amountUsdc), `CCTP userOp: deployed + burned ${fmt(BigInt(cr.amountUsdc))} USDC on Ethereum, waiting for Circle`)
  const cev = (await opEvent(cr.userOpHash!))!
  check(burnMatches(cev.mine.logs, L1_USDC, csafe, { amount: BigInt(cr.amountUsdc), maxFee: BigInt(cr.amountUsdc) - BigInt(cr.outputUsdc), minFinality: FINALITY_STANDARD }), 'DepositForBurn: mintRecipient = the Safe, domain 6 (Base), open caller, no hook')
  console.log(`  deploy+CCTP userOp: actualGasUsed ${cev.mine.actualGasUsed}, gas ${fmt(BigInt(cr.gasUsdc ?? '0'))} USDC at fork price`)
  clock += 11_000
  check((await cbo.status(cctx)).route?.state === 'deposited', 'no attestation yet: still deposited, nothing sent on Base')

  // Circle's part, played on the fork: the message the burn emitted, with the nonce and finality Circle fills in,
  // signed by the fork attester.
  const sent = parseEventLogs({ abi: messageTransmitterV2Abi, eventName: 'MessageSent', logs: cev.mine.logs })
  check(sent.length === 1, 'the burn emitted one CCTP message')
  const raw = sent[0]!.args.message
  const message = concat([sliceHex(raw, 0, 12), toHex(randomBytes(32)), sliceHex(raw, 44, 144), numberToHex(2000, { size: 4 }), sliceHex(raw, 148)])
  const baseBefore = await baseClient.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [csafe] })
  const baseNonce0 = await baseClient.getTransactionCount({ address: baseRelayer.address })
  // Gate = action: a validly attested message that is not this route's burn (another recipient, another amount) never
  // gets a receiveMessage from the operator.
  const otherRecipient = concat([sliceHex(message, 0, 148 + 36), pad(ctx.address, { size: 32 }), sliceHex(message, 148 + 68)])
  const otherAmount = concat([sliceHex(message, 0, 148 + 68), numberToHex(BigInt(cr.amountUsdc) + 1n, { size: 32 }), sliceHex(message, 148 + 100)])
  // ... and a forged answer: the raw emitted message (nonce zero, which Base marks used) with a junk attestation, or
  // the right message signed by a key that is not an enabled attester: never 'filled', never a mint.
  const outsider = privateKeyToAccount(generatePrivateKey())
  for (const [m, att, what] of [[raw, '0x01' as Hex, 'the emitted message with nonce zero and a junk attestation'], [message, await outsider.sign({ hash: keccak256(message) }), 'this message signed by a non-attester']] as const) {
    attestation = { message: m, attestation: att }
    clock += 11_000
    await cbo.tick()
    check((await cbo.status(cctx)).route?.state === 'deposited' && (await baseClient.getTransactionCount({ address: baseRelayer.address })) === baseNonce0, `${what}: not filled, nothing sent on Base`)
  }
  for (const [m, what] of [[otherRecipient, 'another recipient'], [otherAmount, 'another amount']] as const) {
    attestation = { message: m, attestation: await ATTESTER.sign({ hash: keccak256(m) }) }
    clock += 11_000
    await cbo.tick()
    check((await cbo.status(cctx)).route?.state === 'deposited' && (await baseClient.getTransactionCount({ address: baseRelayer.address })) === baseNonce0, `attested message for ${what}: no mint, nothing sent on Base`)
  }
  attestation = { message, attestation: await ATTESTER.sign({ hash: keccak256(message) }) }
  // The day's Base mint budget used up: no mint (a fresh BridgeOut reads the journal).
  const cdir = (cbo as unknown as { stateDir: string }).stateDir
  const jf = join(cdir, 'bridge-out.json')
  const jj = JSON.parse(readFileSync(jf, 'utf8'))
  writeFileSync(jf, JSON.stringify({ ...jj, mintDays: { [new Date(clock).toISOString().slice(0, 10)]: { n: 100, wei: '0' } } }))
  clock += 11_000
  const capped = make({ now: () => clock, minter: true, stateDir: cdir })
  await capped.tick()
  check((await baseClient.getTransactionCount({ address: baseRelayer.address })) === baseNonce0, 'Base mint budget for the day used up: no mint')
  // A mint signed but never broadcast (a crash between the two): its hash has no receipt; after MINT_PENDING_MS the
  // operator mints again instead of waiting forever.
  const jm = JSON.parse(readFileSync(jf, 'utf8'))
  // ... and a rollback: the operator restarts without a paymaster (relayer path) while this burn is unminted and its
  // route is 'unconfirmed'. The minter and the tick run anyway (boot.ts), resolve the burn from the stored bundle hash
  // and mint it.
  jm.routes[cctx.accountKey] = { ...jm.routes[cctx.accountKey], state: 'unconfirmed', mintTx: `0x${'cc'.repeat(32)}`, mintAt: new Date(clock - 11 * 60_000).toISOString() }
  writeFileSync(jf, JSON.stringify({ ...jm, mintDays: {} }))
  // Base gas just under the 2 gwei ceiling, so the relayer would sign maxFeePerGas = 2 x base + tip above it: the
  // signed fee cap is checked before the broadcast and nothing is sent.
  {
    const hot = make({ now: () => clock, minter: true, stateDir: cdir, noPaymaster: true })
    await baseLab.rpc('anvil_setNextBlockBaseFeePerGas', ['0x' + (950_000_000).toString(16)])
    await baseLab.rpc('evm_mine', [])
    await baseLab.rpc('anvil_setNextBlockBaseFeePerGas', ['0x' + (950_000_000).toString(16)])
    const gp = await baseClient.getGasPrice()
    clock += 11_000
    await hot.tick()
    check(gp <= 2_000_000_000n && (await baseClient.getTransactionCount({ address: baseRelayer.address })) === baseNonce0 && (await hot.status(cctx)).route?.state === 'deposited', `Base gas ${gp} wei (under the ceiling) but the signed fee cap above 2 gwei: no mint sent (rolled-back operator, burn resolved first)`)
    await baseLab.rpc('anvil_setNextBlockBaseFeePerGas', ['0x' + (10_000_000).toString(16)])
    await baseLab.rpc('evm_mine', [])
  }
  const cbo2 = make({ now: () => clock, minter: true, stateDir: cdir, noPaymaster: true })
  check(cbo2.pendingCctp() === 1, 'after the rollback: one CCTP move to finish on Base')
  clock += 11_000
  await cbo2.tick()
  const minted = (await cbo2.status(cctx)).route!
  const baseAfter = await baseClient.readContract({ address: BASE_USDC, abi: erc20Abi, functionName: 'balanceOf', args: [csafe] })
  const mintRc = minted.mintTx ? await baseClient.getTransactionReceipt({ hash: minted.mintTx }) : null
  check(minted.mintTx !== `0x${'cc'.repeat(32)}`, 'rolled back to the relayer path: the unconfirmed burn resolved and the lost mint replaced by a new one')
  check(minted.state === 'filled' && minted.fillTx === minted.mintTx && baseAfter - baseBefore === BigInt(cr.amountUsdc), `minted on Base by the operator: +${fmt(baseAfter - baseBefore)} USDC at the same Safe, receiveMessage gas ${mintRc?.gasUsed}`)
  clock += 11_000
  check((await cbo2.status(cctx)).route?.state === 'filled', 'status stays filled')
  const nonces = JSON.parse(readFileSync(jf, 'utf8')).cctpNonces?.[cctx.accountKey] ?? []
  check(nonces.length === 1 && nonces[0] === sliceHex(message, 12, 44).toLowerCase(), 'the minted nonce is recorded for the account')
  // Replay: the same (genuine) attestation offered for another route of this account is refused.
  const jr = JSON.parse(readFileSync(jf, 'utf8'))
  jr.routes[cctx.accountKey] = { ...jr.routes[cctx.accountKey], id: 'replay', state: 'deposited', fillTx: undefined, mintTx: undefined }
  writeFileSync(jf, JSON.stringify(jr))
  clock += 11_000
  const replay = make({ now: () => clock, minter: true, stateDir: cdir })
  const nonceBefore = await baseClient.getTransactionCount({ address: baseRelayer.address })
  await replay.tick()
  check((await replay.status(cctx)).route?.state === 'deposited' && (await baseClient.getTransactionCount({ address: baseRelayer.address })) === nonceBefore, 'an earlier move\'s attestation for another route: not filled, nothing sent')
  const mints = Object.values(JSON.parse(readFileSync(jf, 'utf8')).mintDays ?? {})[0] as { n: number; wei: string } | undefined
  const l1f = (mintRc as { l1Fee?: bigint | null } | null)?.l1Fee
  const real = mintRc ? mintRc.gasUsed * mintRc.effectiveGasPrice + (l1f ?? 0n) : -1n
  check(mints?.n === 1 && (l1f != null ? BigInt(mints.wei) === real : BigInt(mints.wei) >= real), `Base mint charged to the day: ${mints?.wei} wei (receipt cost ${real}, l1Fee ${l1f ?? 'absent: the bound stays charged'})`)

  // ---- 3. What the first move costs at today's mainnet gas --------------------------------------------------------
  // anvil answers 1 gwei for the priority fee; the upstream node's answer is what a bundler would see today.
  const priority = await upstream.estimateMaxPriorityFeePerGas()
  const price = mainnetBlock.baseFeePerGas! + priority
  console.log(`  mainnet now: base fee ${mainnetBlock.baseFeePerGas} + priority ${priority} = ${price} wei`)
  const usdcAtPrice = (g: bigint, p: bigint) => (g * p * rate) / 10n ** 18n
  console.log('\n  cost of the first move (deploy + gas in USDC + bridge), Pimlico rate without markup:')
  for (const [label, g] of [['Across', deployGasUsed], ['CCTP', cev.mine.actualGasUsed], ['Across, deployed account', ev2.mine.actualGasUsed]] as const) {
    const parts = [price, 100_000_000n, 1_000_000_000n, 5_000_000_000n].map((p) => `${fmt(usdcAtPrice(g + 60_000n, p))} USDC at ${(Number(p) / 1e9).toFixed(3)} gwei`)
    console.log(`  ${label}: ${g} gas (+60k postOp) -> ${parts.join(', ')}`)
  }
} finally {
  for (const b of bundlers) b.stop()
  for (const f of [eth, baseFork]) {
    f.anvil.kill()
    f.proxy.stop()
  }
}
console.log(failures === 0 ? '\nall checks passed' : `\n${failures} check(s) failed`)
process.exit(failures === 0 ? 0 : 1)

function getAddressEq(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase()
}
