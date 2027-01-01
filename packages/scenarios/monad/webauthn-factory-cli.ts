// otto/mamoru#496: SafeWebAuthnSignerFactory on Monad mainnet at its Base address.
//
//   bun run monad:deploy-webauthn-factory              dry run against https://rpc.monad.xyz (default, sends nothing)
//   bun run monad:deploy-webauthn-factory --execute    sign with MAMORU_MONAD_DEPLOYER_KEY and send
//   --rpc <url>      another Monad RPC (an anvil fork of Monad for a rehearsal); its chain id must still be 143
//   --base-rpc <url> Base RPC for the byte-for-byte runtime comparison (default https://mainnet.base.org)
//   --version <v>    0.2.0 (default, the one Mamoru uses) or 0.2.1 (Safe's later release, replayed for the network only)
//   --from <addr>    address to price and check the balance of in a dry run without the key
//
// Idempotent: a factory with Base's code is not redeployed; foreign code at the address aborts. The key is read from the
// environment only and never printed. After 0.2.0 lands: pin it in packages/registry/monad.json (bun run registry:pin, as
// for any entry) and drop it from MISSING_ON_MONAD in registry.test.ts. 0.2.1 never enters the registry.
import { parseArgs } from 'node:util'
import { createPublicClient, createWalletClient, defineChain, http, keccak256, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { MONAD_CHAIN_ID, formatMon, gasLimitFor, monadscan } from './mainnet-policies.ts'
import { FACTORY_VERSIONS, factorySpec, observeFactory, planFactory, readSingleton } from './webauthn-factory.ts'

const KEY_ENV = 'MAMORU_MONAD_DEPLOYER_KEY'
const BASE_CHAIN_ID = 8453
const EXPECTED_DEPLOYER = '0x40eDADDd19dCE5478BEAbF9b0cA12202Fb90d0F3' as Address

/** Strict: an unknown, repeated or valueless flag aborts. Falling back to a default would send something else. */
function flags() {
  try {
    const { values, tokens } = parseArgs({ args: process.argv.slice(2), options: { execute: { type: 'boolean' }, rpc: { type: 'string' }, 'base-rpc': { type: 'string' }, version: { type: 'string' }, from: { type: 'string' } }, strict: true, allowPositionals: false, tokens: true })
    const names = tokens.flatMap((t) => (t.kind === 'option' ? [t.name] : []))
    const bad = names.find((n, k) => names.indexOf(n) !== k) ?? Object.entries(values).find(([, v]) => v === '')?.[0]
    return bad ? fail(`--${bad} is repeated or empty`) : values
  } catch (e) {
    return fail((e as Error).message)
  }
}

const args = flags()
const execute = args.execute ?? false
const rpc = args.rpc ?? 'https://rpc.monad.xyz'
const baseRpc = args['base-rpc'] ?? 'https://mainnet.base.org'
const version = FACTORY_VERSIONS.find((v) => v === (args.version ?? '0.2.0')) ?? fail(`--version ${args.version}: expected ${FACTORY_VERSIONS.join(' or ')}`)

const monadChain = defineChain({ id: MONAD_CHAIN_ID, name: 'Monad', nativeCurrency: { name: 'MON', symbol: 'MON', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } })
const client = createPublicClient({ chain: monadChain, transport: http(rpc, { timeout: 60_000 }) }) as PublicClient
const base = createPublicClient({ transport: http(baseRpc, { timeout: 60_000 }) }) as PublicClient

function host(u: string): string {
  try {
    return new URL(u).host
  } catch {
    return 'unparseable'
  }
}

function fail(msg: string): never {
  console.error(`ABORT: ${msg}`)
  process.exit(1)
}

async function main(): Promise<void> {
  console.log(`mode: ${execute ? 'EXECUTE' : 'dry run'} · rpc ${host(rpc)} · base ${host(baseRpc)}`)
  const chainId = await client.getChainId()
  if (chainId !== MONAD_CHAIN_ID) fail(`chain id ${chainId}, expected ${MONAD_CHAIN_ID} (Monad mainnet)`)
  console.log(`chain id ${chainId} ok, block ${await client.getBlockNumber()}`)

  const raw = process.env[KEY_ENV]
  let account: ReturnType<typeof privateKeyToAccount> | null = null
  if (raw) {
    const k = (raw.trim().startsWith('0x') ? raw.trim() : `0x${raw.trim()}`) as Hex
    try {
      account = privateKeyToAccount(k)
    } catch {
      fail(`${KEY_ENV} is not a valid private key`)
    }
  } else if (execute) fail(`--execute needs ${KEY_ENV} in the environment`)
  const from = (account?.address ?? (args.from as Address | undefined) ?? EXPECTED_DEPLOYER) as Address
  console.log(`signer ${from}${account ? ' (from env key)' : ' (no key: dry run pricing only)'}${from.toLowerCase() === EXPECTED_DEPLOYER.toLowerCase() ? '' : ` — NOTE: expected deployer is ${EXPECTED_DEPLOYER}`}`)

  const spec = factorySpec(version)
  if (((await client.getCode({ address: spec.deployer })) ?? '0x') === '0x') fail(`CREATE2 deployer ${spec.deployer} has no code`)
  const baseChainId = await base.getChainId()
  if (baseChainId !== BASE_CHAIN_ID) fail(`--base-rpc is chain id ${baseChainId}, expected ${BASE_CHAIN_ID} (Base)`)
  const baseCode = (await base.getCode({ address: spec.address })) ?? '0x'
  if (baseCode === '0x') fail(`no code on Base at ${spec.address}`)
  if (keccak256(baseCode) !== spec.codeHash) fail(`Base has code of hash ${keccak256(baseCode)} at ${spec.address}, pinned ${spec.codeHash}`)

  const plan = planFactory(spec, await observeFactory(client, spec))
  console.log(`\n${spec.name} ${spec.version}`)
  console.log(`  target    ${spec.address} (CREATE2 of the ${spec.originChain} calldata ${spec.originTx})`)
  console.log(`  code      ${plan.deployed ? 'present, Base code hash' : 'none'}`)
  console.log(`  to do     ${plan.steps.length ? plan.steps.map((x) => x.kind).join(' + ') : 'nothing'}`)
  if (!plan.steps.length) {
    await verify()
    return
  }

  const step = plan.steps[0]!
  const est = await client.estimateGas({ account: from, to: step.to, data: step.data })
  const limit = gasLimitFor(est)
  const gasPrice = await client.getGasPrice()
  const fees = await client.estimateFeesPerGas().catch(() => null)
  const maxFee = fees?.maxFeePerGas ?? gasPrice
  const need = limit * maxFee
  const balance = await client.getBalance({ address: from })
  console.log(`\nplan (one tx; Monad charges gas LIMIT x price):`)
  console.log(`  deploy   estimate ${est} -> limit ${limit} = ${formatMon(need)} MON at max fee ${maxFee} wei (${formatMon(limit * gasPrice)} MON at gas price)`)
  console.log(`  balance  ${formatMon(balance)} MON at ${from}`)
  const short = need - balance
  if (short > 0n) console.log(`  SHORTFALL ${formatMon(short)} MON (send at least this to ${from})`)
  if (!execute) {
    console.log('\ndry run: nothing sent. Re-run with --execute to send.')
    return
  }
  if (short > 0n) fail(`insufficient MON: shortfall ${formatMon(short)} MON at ${from}`)

  const wallet = createWalletClient({ account: account!, chain: monadChain, transport: http(rpc, { timeout: 120_000 }) })
  const hash = await wallet.sendTransaction({ to: step.to, data: step.data, gas: limit, maxFeePerGas: maxFee, maxPriorityFeePerGas: fees?.maxPriorityFeePerGas ?? 0n })
  const r = await client.waitForTransactionReceipt({ hash, timeout: 120_000 })
  console.log(`  deploy: ${r.status} gasUsed ${r.gasUsed}/${limit} ${monadscan.tx(hash)} block ${r.blockNumber}`)
  if (r.status !== 'success') fail(`deploy reverted (${hash})`)
  if (planFactory(spec, await observeFactory(client, spec)).steps.length) fail('after sending, the factory is still missing')
  await verify()
}

async function verify(): Promise<void> {
  const spec = factorySpec(version)
  const [m, b] = await Promise.all([client.getCode({ address: spec.address }), base.getCode({ address: spec.address })])
  const same = !!m && !!b && m.toLowerCase() === b.toLowerCase()
  console.log(`\nverify: Monad runtime ${same ? 'IDENTICAL to' : 'DIFFERENT from'} Base (${((m?.length ?? 2) - 2) / 2} bytes) ${monadscan.address(spec.address)}`)
  if (!same) fail('Monad runtime differs from Base')
  const s = await readSingleton(client, spec)
  console.log(`  SINGLETON ${s.singleton} ${s.matches ? '(as computed offline)' : '(NOT the computed address)'}`)
  if (!s.matches) fail('the singleton is not where owner addresses are computed from')
}

main().catch((e) => {
  console.error(`ABORT: ${(e as Error).message?.split('\n')[0] ?? e}`)
  process.exit(1)
})
