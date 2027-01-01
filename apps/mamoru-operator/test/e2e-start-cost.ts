// otto/mamoru#667: the live operator on an anvil fork of Base (chain id 8453) signs a new account up, and the account pays for
// it out of its first deposit. The owner approves with nothing in the account; a deposit one cent short waits, and the
// cent that was missing starts it with no new signature:
//   the Safe is created -> its ETH reserve goes in -> one transaction enables the engine (conservador-live-v8) and pays the
//   relayer exactly what the approval said -> the rest of the deposit is still in the Safe.
// It also measures the gas of a whole sign-up, which START_GAS (start-cost.ts) is an estimate of.
//
// RPC: E2E_RPC_URL, a public node when unset (e2e-env.ts). Run: bun run e2e:all start-cost
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseEventLogs, toHex, type Hex } from 'viem'
import { START_COST_MAX_USDC, type AccountContext, type FundingView, type OpView, type OwnerSignature, type OwnerTxToSign } from '@mamoru/domain'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { P256_N } from '@mamoru/account/live'
import { webAuthnSigner } from '@mamoru/account/safe'
import { settingsResponseSignature } from '@mamoru/operator-auth'
import { address, baseRegistry, erc20Abi } from '@mamoru/registry'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startEnginePort, startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { bootOperator } from '../src/boot.ts'
import { START_GAS } from '../src/start-cost.ts'
import { signedCall, warmPrepare } from './e2e-client.ts'
import { e2eBaseEnv } from './e2e-env.ts'
import { catchUpClock, depositUsdc, forkUpstreamArgs, settledForkArgs } from './fork-funding.ts'

e2eBaseEnv({ livePolicy: true })
/** What must be left after the cost (MIN_DEPLOY_USDC), and how far under it the first deposit falls. */
const LEFT = 1_000_000n
const SHORT = 10_000n
const USDC = address('USDC', baseRegistry)
const t0 = Date.now()
const log = (m: string) => console.log(`[e2e-start-cost +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`)
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`E2E FAILED: ${what}`)
  log(`ok  ${what}`)
}

// --- fork -----------------------------------------------------------------
const proxy = startForkProxy('RPC_URL')
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
const port = portProbe.port as number
portProbe.stop(true)
const argv = ['--fork-url', proxy.url, ...(await settledForkArgs(proxy.url)), ...forkUpstreamArgs(), '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--slots-in-an-epoch', '1', '--block-time', '1', '--no-request-size-limit']
assertNoKeyInArgv(argv, ['RPC_URL', 'BASE_RPC_URL'])
const dir = mkdtempSync(join(tmpdir(), 'mamoru-operator-e2e-start-cost-'))
const anvil = Bun.spawn([Bun.which('anvil') ?? join(homedir(), '.foundry/bin/anvil'), ...argv], { stdout: Bun.file(join(dir, 'anvil.log')), stderr: Bun.file(join(dir, 'anvil.log')), env: sanitizedEnv() })
const anvilUrl = `http://127.0.0.1:${port}/`
const lab = new Lab(anvilUrl, 8453)
for (let i = 0; ; i++) {
  try {
    await lab.client.getBlockNumber()
    break
  } catch {
    if (i > 300) throw new Error('anvil did not start')
    await Bun.sleep(200)
  }
}
const enginePort = startEnginePort(anvilUrl)

// --- the app Worker's settings: v8 for everybody, as on Base now -------------------
const secret = randomBytes(32).toString('hex')
const worker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch() {
    const text = JSON.stringify({ versions: [], strategies: {}, betaAccounts: [], flags: { base_v8: true }, scopedFlags: { base_v8: null }, servedAt: new Date().toISOString() })
    return new Response(text, { status: 200, headers: { 'x-mamoru-sig': await settingsResponseSignature(secret, text, Math.floor(Date.now() / 60_000)) } })
  },
})
let stopOperator = () => {}
const cleanup = async () => {
  stopOperator()
  worker.stop(true)
  enginePort.stop()
  anvil.kill()
  await anvil.exited
  proxy.stop()
}

try {
  log(`fork of Base at block ${await lab.client.getBlockNumber()}, chain ${await lab.client.getChainId()}`)
  await catchUpClock(lab)
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
  const saltNonce = BigInt(Date.now())
  const ctx: AccountContext = {
    accountKey: `e2e-start-cost-${saltNonce}`,
    chainId: 8453,
    address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
    owners,
    saltNonce: saltNonce.toString(),
    passkey: { credentialId: 'e2e', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
  }
  const safe = ctx.address

  process.env.MAMORU_LIVE = '1'
  process.env.MAMORU_HEAD_LAG = '0'
  const op = await bootOperator({ httpIdleTimeoutSec: 0, blockTimeMs: 1_000, rpcUrl: enginePort.url, secret, stateDir: join(dir, 'state'), port: 0, reviewMs: 2_000, waitBlockMs: 1_100, policyId: 'conservador-live-v2', settingsUrl: `http://127.0.0.1:${worker.port}/` })
  stopOperator = op.stop
  const relayer = op.operator.relayer.address as Hex
  await lab.setBalance(relayer, 10n ** 18n)
  await (op.operator.cfg.settings as unknown as { pull(): Promise<unknown> }).pull()

  const header = (c: AccountContext) => Buffer.from(JSON.stringify(c)).toString('base64url')
  const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown, c: AccountContext = ctx) => signedCall<T>(op.url, secret, method, `/api/accounts/${ctx.accountKey}/${path}`, header(c), body)
  const ops = async () => (await call<{ ops: OpView[] }>('GET', 'ops')).json.ops
  const funding = async () => (await call<FundingView>('GET', 'funding')).json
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
  function browserSign(t: OwnerTxToSign): OwnerSignature {
    const a = passkey.assert(t.safeTxHash as Hex)
    const s = randomBytes(1)[0]! & 1 ? P256_N - a.s : a.s
    return { prepareId: t.prepareId, authenticatorData: Buffer.from(a.authenticatorData.slice(2), 'hex').toString('base64url'), clientDataJSON: Buffer.from(a.clientDataJSON).toString('base64url'), signature: Buffer.from(der(a.r, s)).toString('base64url') }
  }

  // --- the approval, signed with nothing in the account ------------------------------
  const paying: AccountContext = { ...ctx, startCost: true }
  await warmPrepare(op.operator, () => op.operator.prepareActivate(paying))
  // The body asks for no charge and the signed context for one: the context decides.
  const prep = await call<OwnerTxToSign>('POST', 'activate/prepare', { startCost: false }, paying)
  check(prep.status === 200, `prepared: ${prep.json.summary?.find((l) => l.startsWith('Pay ')) ?? JSON.stringify(prep.json)}`)
  const cost = BigInt(prep.json.startCostUsdc ?? 0)
  const reserve = BigInt(prep.json.startReserveUsdc ?? 0)
  check(cost > reserve && reserve > 0n && cost <= START_COST_MAX_USDC, `it pays ${cost} USDC units, ${reserve} of them for the reserve, at most ${START_COST_MAX_USDC}`)
  const armed = await call<OpView>('POST', 'activate', browserSign(prep.json))
  check(armed.status === 200 && armed.json.code === 'ARMED', `signed with 0 USDC: it waits (${armed.json.opId})`)
  check(BigInt((await funding()).deployMinUsdc ?? 0) === cost + LEFT, `funding asks for ${cost + LEFT}`)

  // --- a cent short: nothing happens --------------------------------------------------
  const from = await lab.client.getBlockNumber({ cacheTime: 0 })
  const nonce = await lab.client.getTransactionCount({ address: relayer })
  await depositUsdc(lab, USDC, safe, cost + LEFT - SHORT)
  await Bun.sleep(30_000)
  const waiting = await funding()
  check(BigInt(waiting.usdc) === cost + LEFT - SHORT && !waiting.deployed && !waiting.active, `${waiting.usdc} in the account, a cent short: no Safe, no engine`)
  check((await lab.client.getTransactionCount({ address: relayer })) === nonce, 'the relayer sent nothing for it')
  check((await ops()).find((o) => o.opId === armed.json.opId)?.code === 'ARMED', 'the approval still waits')

  // --- the cent lands: no new signature --------------------------------------------------
  await depositUsdc(lab, USDC, safe, SHORT)
  let done: OpView | undefined
  for (const until = Date.now() + 600_000; ; ) {
    done = (await ops()).find((o) => o.opId === armed.json.opId)
    if (done?.state === 'confirmed' || done?.state === 'failed') break
    if (Date.now() > until) throw new Error(`E2E FAILED: the approval is still ${done?.state} ${done?.code ?? ''}`)
    await Bun.sleep(1_000)
  }
  check(done.state === 'confirmed', `the approval ran: ${done.state} ${done.code ?? ''} ${done.txHash}`)

  // --- what it paid, read from its receipt and at its block ------------------------------------
  const receipt = await lab.client.getTransactionReceipt({ hash: done.txHash as Hex })
  const at = { blockNumber: receipt.blockNumber }
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()
  const moves = parseEventLogs({ abi: erc20Abi, eventName: 'Transfer', logs: receipt.logs }).filter((l) => same(l.address, USDC))
  const args = (l: (typeof moves)[number]) => l.args as { from: Hex; to: Hex; value: bigint }
  check(moves.length === 1 && same(args(moves[0]!).from, safe) && same(args(moves[0]!).to, relayer) && args(moves[0]!).value === cost, `its one USDC transfer is ${cost} from the Safe to the relayer`)
  const usdcAt = (who: Hex) => lab.client.readContract({ address: USDC, abi: erc20Abi, functionName: 'balanceOf', args: [who], ...at }) as Promise<bigint>
  check((await usdcAt(safe)) === LEFT, `the rest is in the Safe: ${LEFT}`)
  check((await usdcAt(relayer)) === cost, `the relayer has ${cost}`)
  const eth = await lab.client.getBalance({ address: safe, ...at })
  check(eth >= BigInt(waiting.gasReserveWei), `the reserve is in the Safe: ${eth} wei, at least ${waiting.gasReserveWei}`)
  const view = await funding()
  check(view.deployed && view.active && view.startCostUsdc === undefined, 'the engine runs, and nothing more is asked for')
  check(done.startCostUsdc === cost.toString() && done.startReserveUsdc === reserve.toString(), 'the history has what it paid')

  // --- the gas of the whole sign-up ---------------------------------------------------------------
  const sent: { to: Hex | null; gas: bigint }[] = []
  for (let n = from + 1n; n <= receipt.blockNumber; n++) {
    const block = await lab.client.getBlock({ blockNumber: n, includeTransactions: true })
    for (const t of block.transactions) if (same(t.from, relayer)) sent.push({ to: t.to, gas: (await lab.client.getTransactionReceipt({ hash: t.hash })).gasUsed })
  }
  check(sent.length === 3, `the relayer sent three transactions: ${sent.map((t) => `${t.gas} gas`).join(', ')}`)
  const used = sent.reduce((a, t) => a + t.gas, 0n)
  log(`GAS create ${sent[0]!.gas}, reserve ${sent[1]!.gas}, activation ${sent[2]!.gas}: ${used} in all; START_GAS ${START_GAS} (${(Number((START_GAS * 10_000n) / used) / 100).toFixed(1)} % of it)`)
  check(used <= (START_GAS * 11n) / 10n && used >= (START_GAS * 8n) / 10n, 'START_GAS is within 10 % under and 25 % over what a sign-up uses')

  check(enginePort.stats().rejectedLabMethods === 0, 'the operator made no anvil_/evm_ call')
  log('RESULT PASS')
  rmSync(dir, { recursive: true, force: true })
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
} finally {
  await cleanup()
}
process.exit(process.exitCode ?? 0)
