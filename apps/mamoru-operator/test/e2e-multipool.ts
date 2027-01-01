// E2E of conservador-live-v2 on an anvil fork of Base (chain id 8453): 20 USDC -> the engine invests across
// USDC/USDT 0.01%, USDC/cbBTC 0.05% and WETH/USDC 0.3% near 50/40/10; a withdraw reduces stables first; stop
// closes every position and swaps everything back to USDC.
// The upstream RPC comes from the environment only (E2E_RPC_URL, else a public Base node; see e2e-env.ts)
// and reaches anvil through a loopback proxy; the operator talks to anvil through the engine port, which
// refuses anvil_* methods. Blocks advance by themselves (--block-time 1), so the operator runs unchanged.
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { toHex, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, FundingView, OpView, OwnerSignature, OwnerTxToSign, TransferPlan, WithdrawAsset } from '@mamoru/domain'
import { baseRegistry, address } from '@mamoru/registry'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { P256_N } from '@mamoru/account/live'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startEnginePort, startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { WHALE } from '../../../packages/scenarios/fixtures/world.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { bootOperator } from '../src/boot.ts'
import { positionUsdc, readSafe, inUsdc } from '../src/chain.ts'
import { signedCall, warmPrepare } from './e2e-client.ts'
import { catchUpClock, forkUpstreamArgs, settledForkArgs } from './fork-funding.ts'
import { e2eBaseEnv } from './e2e-env.ts'

// otto/mamoru#450: never the live operator's env or provider; the live policy contracts set explicitly.
e2eBaseEnv({ livePolicy: true })

const DEPOSIT = 20_000_000n
const WITHDRAW = 3_000_000n
const SINK = '0x000000000000000000000000000000000000dEaD' as const
const t0 = Date.now()
const log = (m: string) => console.log(`[e2e +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`)
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`E2E FAILED: ${what}`)
  log(`ok  ${what}`)
}

// --- fork -----------------------------------------------------------------
const proxy = startForkProxy('RPC_URL', { chainId: 8453 })
const anvilBin = Bun.which('anvil') ?? join(homedir(), '.foundry/bin/anvil')
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
const port = portProbe.port as number
portProbe.stop(true)
const argv = ['--fork-url', proxy.url, '--no-storage-caching', ...(await settledForkArgs(proxy.url)), ...forkUpstreamArgs(), '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--slots-in-an-epoch', '1', '--block-time', '1', '--no-request-size-limit']
assertNoKeyInArgv(argv, ['RPC_URL', 'BASE_RPC_URL'])
const dir = mkdtempSync(join(tmpdir(), 'mamoru-operator-e2e-'))
const anvil = Bun.spawn([anvilBin, ...argv], { stdout: Bun.file(join(dir, 'anvil.log')), stderr: Bun.file(join(dir, 'anvil.log')), env: sanitizedEnv() })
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
let stopOperator = () => {}
const cleanup = async () => {
  stopOperator()
  enginePort.stop()
  anvil.kill()
  await anvil.exited
  proxy.stop()
}

try {
  log(`fork of Base at block ${await lab.client.getBlockNumber()}, chain ${await lab.client.getChainId()}`)
  await catchUpClock(lab)

  // --- the account, as the Worker would describe it ------------------------
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
  const saltNonce = BigInt(Date.now())
  const ctx: AccountContext = {
    accountKey: `e2e-${saltNonce}`,
    chainId: 8453,
    address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
    owners,
    saltNonce: saltNonce.toString(),
    passkey: { credentialId: 'e2e', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
  }
  await lab.whaleTransfer('USDC', WHALE, ctx.address, DEPOSIT)
  log(`counterfactual Safe ${ctx.address} funded with ${DEPOSIT} USDC units`)

  // --- operator, live on "8453" ------------------------------------------------
  process.env.MAMORU_LIVE = '1'
  // anvil is one node: no head lag to absorb (live default 3 blocks, see rpc-proxy.ts)
  process.env.MAMORU_HEAD_LAG = '0'
  const secret = randomBytes(32).toString('hex')
  const op = await bootOperator({ httpIdleTimeoutSec: 0, blockTimeMs: 1_000, rpcUrl: enginePort.url, secret, stateDir: join(dir, 'state'), port: 0, reviewMs: 2_000, waitBlockMs: 1_100, policyId: 'conservador-live-v2' })
  stopOperator = op.stop
  check(op.operator.cfg.live, 'operator is live on chain 8453 with MAMORU_LIVE=1')
  await lab.setBalance(op.operator.relayer.address, 10n ** 18n)

  const header = Buffer.from(JSON.stringify(ctx)).toString('base64url')
  async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<{ status: number; json: T }> {
    return signedCall<T>(op.url, secret, method, path, header, body)
  }
  const base = `/api/accounts/${ctx.accountKey}`
  const funding = async () => (await call<FundingView>('GET', `${base}/funding`)).json
  const ops = async () => (await call<{ ops: OpView[] }>('GET', `${base}/ops`)).json.ops

  // auth is enforced
  const bad = await fetch(`${op.url}${base}/funding`, { headers: { 'x-mamoru-account': header, 'x-mamoru-sig': '00'.repeat(32) } })
  check(bad.status === 401, 'a wrong HMAC is refused with 401')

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
  /** What navigator.credentials.get returns, posted as OwnerSignature (high s half the time, as browsers do). */
  function browserSign(t: OwnerTxToSign): OwnerSignature {
    const a = passkey.assert(t.safeTxHash)
    const s = randomBytes(1)[0]! & 1 ? P256_N - a.s : a.s
    return {
      prepareId: t.prepareId,
      authenticatorData: Buffer.from(a.authenticatorData.slice(2), 'hex').toString('base64url'),
      clientDataJSON: Buffer.from(a.clientDataJSON).toString('base64url'),
      signature: Buffer.from(der(a.r, s)).toString('base64url'),
    }
  }
  async function waitOp(opId: string, what: string, timeoutMs = 120_000): Promise<OpView> {
    const until = Date.now() + timeoutMs
    for (;;) {
      const o = (await ops()).find((x) => x.opId === opId)
      if (o && (o.state === 'confirmed' || o.state === 'failed')) {
        check(o.state === 'confirmed', `${what} confirmed (${o.txHash} block ${o.block})`)
        return o
      }
      if (Date.now() > until) throw new Error(`E2E FAILED: ${what} still ${o?.state}`)
      await Bun.sleep(1_000)
    }
  }
  let lastPlan: TransferPlan | undefined
  /** otto/mamoru#449: the USDC the activation converts to the Safe's ETH gas reserve, read from the summary the owner signs. */
  let reserveUsdc = 0n
  async function ownerAction(kind: 'activate' | 'transfer' | 'stop', prepareBody?: unknown): Promise<OpView> {
    const prep = await call<OwnerTxToSign | TransferPlan>('POST', `${base}/${kind}/prepare`, prepareBody)
    if (prep.status !== 200) throw new Error(`E2E FAILED: ${kind}/prepare ${prep.status} ${JSON.stringify(prep.json)}`)
    const tx = 'ownerTx' in prep.json ? prep.json.ownerTx : prep.json
    if ('reduce' in prep.json) {
      lastPlan = prep.json
      log(`transfer plan reduce ${JSON.stringify(prep.json.reduce)} receive ${JSON.stringify(prep.json.receive)}`)
    }
    log(`${kind} to sign: ${tx.summary.join(' | ')}`)
    if (kind === 'activate') {
      // fmtUnitsExact: whole units, then up to 6 decimals without trailing zeros.
      const r = tx.summary.map((l) => /^Convert ([0-9]+)(?:\.([0-9]{1,6}))? USDC to at least .* gas reserve$/.exec(l)).find(Boolean)
      if (r) reserveUsdc = BigInt(r[1]!) * 1_000_000n + BigInt((r[2] ?? '').padEnd(6, '0'))
    }
    const res = await call<OpView>('POST', `${base}/${kind}`, browserSign(tx))
    if (res.status !== 200) throw new Error(`E2E FAILED: ${kind} ${res.status} ${JSON.stringify(res.json)}`)
    return waitOp(res.json.opId, `owner ${kind}`)
  }

  const BUCKETS: [string, string][] = [
    ['stables', 'pool:USDC/USDT/100'],
    ['btc', 'pool:USDC/cbBTC/500'],
    ['risk', 'pool:WETH/USDC/3000'],
  ]
  const VOLATILE: Record<string, string> = { 'pool:USDC/USDT/100': 'USDT', 'pool:USDC/cbBTC/500': 'cbBTC', 'pool:WETH/USDC/3000': 'WETH' }
  /** Value per bucket in USDC units (positions + idle volatile, at slot0), idle USDC and the total. */
  async function mix() {
    const r = await readSafe(lab.client, ctx.address, baseRegistry)
    const per = BUCKETS.map(([b, pool]) => {
      const px = r.prices[pool]!.sqrtPriceX96
      const pos = r.positions.filter((p) => p.pool === pool).reduce((s, p) => s + positionUsdc(p, px, baseRegistry), 0n)
      return { b, pool, value: pos + inUsdc(pool, VOLATILE[pool]!, r.tokens[VOLATILE[pool]!] ?? 0n, px, baseRegistry), positions: r.positions.filter((p) => p.pool === pool).length }
    })
    const total = r.usdc + per.reduce((s, x) => s + x.value, 0n)
    const pct = (v: bigint) => Number((v * 10_000n) / (total || 1n)) / 100
    return { r, per, total, idle: r.usdc, text: `${per.map((x) => `${x.b} ${pct(x.value)}% (${x.positions} pos)`).join(', ')}, idle USDC ${pct(r.usdc)}%, total ${total}` }
  }

  const f0 = await funding()
  check(!f0.deployed && f0.usdc === DEPOSIT.toString() && !f0.active, `funding before activation: not deployed, ${f0.usdc} USDC, inactive`)

  // --- activate: one passkey signature enables the enter grants of the three pairs ---
  // Warm the cold fork in-process first (see warmPrepare): the signed prepare then fits the operator's idle timeout.
  await warmPrepare(op.operator, () => op.operator.prepareActivate(ctx))
  const activate = await ownerAction('activate')
  const f1 = await funding()
  check(f1.deployed && f1.active, `Safe deployed, engine active (${activate.txHash})`)

  // --- the engine invests until it holds: a position in each pool, idle USDC below 1% ---
  const until = Date.now() + 480_000
  let m = await mix()
  const steps = new Set<string>()
  for (;;) {
    const pr = (await funding()).progress
    if (pr) steps.add(`${pr.step}${pr.pool ? ` ${pr.pool}` : ''}`)
    const all = await ops()
    const enters = all.filter((o) => o.kind === 'enter')
    const failed = enters.filter((o) => o.state === 'failed')
    if (failed.length) log(`engine failures so far: ${failed.map((o) => `${o.opId} ${o.code}`).join(', ')}`)
    m = await mix()
    const settled = enters.every((o) => o.state === 'confirmed' || o.state === 'failed')
    if (m.per.every((x) => x.positions > 0) && m.idle * 100n < m.total && settled) break
    if (Date.now() > until) throw new Error(`E2E FAILED: engine did not allocate: ${m.text}; ops ${JSON.stringify(enters.map((o) => `${o.opId}:${o.state}:${o.code}`))}`)
    await Bun.sleep(3_000)
  }
  // a few more reviews: nothing left to do
  await Bun.sleep(8_000)
  m = await mix()
  const confirmed = (await ops()).filter((o) => o.kind === 'enter' && o.state === 'confirmed')
  check(true, `ALLOCATION ${m.text}; ${confirmed.length} engine ops confirmed`)
  const w = m.per.map((x) => Number((x.value * 10_000n) / m.total) / 100)
  check(Math.abs(w[0]! - 50) < 3 && Math.abs(w[1]! - 40) < 3 && Math.abs(w[2]! - 10) < 3, `weights ${w.join('/')} within 3 points of 50/40/10`)
  const f2 = await funding()
  check(new Set(f2.positions.map((p) => p.pool)).size === 3, `GET funding lists positions in ${[...new Set(f2.positions.map((p) => p.pool))].join(', ')}`)
  const valued = f2.positions.reduce((a, p) => a + BigInt(p.valueUsdc ?? '0'), 0n)
  const invested = m.total - m.idle
  check(
    f2.positions.every((p) => p.amounts?.length === 2 && p.valueUsdc !== undefined) && valued * 100n >= invested * 90n && valued * 100n <= invested * 101n,
    `GET funding values every position with both legs: ${f2.positions.map((p) => `${p.amounts!.map((a) => `${a.amount} ${a.token}`).join(' + ')} = ${p.valueUsdc}`).join('; ')} (sum ${valued}, invested ${invested})`,
  )
  check(f2.progress === null, `GET funding progress is null when idle; seen while allocating: ${[...steps].join(', ') || 'none'}`)

  // --- withdraw more than the idle USDC: only the stables bucket is reduced ---
  const sinkBefore = await lab.balanceOf('USDC', SINK)
  const before = await mix()
  const wd = await ownerAction('transfer', { to: SINK, amountUsdc: WITHDRAW.toString() })
  const reduced = lastPlan!.reduce.map((x) => x.tokenId)
  const stableIds = before.r.positions.filter((p) => p.pool === 'pool:USDC/USDT/100').map((p) => p.tokenId.toString())
  check((await lab.balanceOf('USDC', SINK)) - sinkBefore === WITHDRAW && reduced.length > 0 && reduced.every((id) => stableIds.includes(id)), `withdraw ${WITHDRAW} reduced only stables positions ${reduced.join(', ')} (${wd.txHash})`)
  log(`after withdraw: ${(await mix()).text}`)

  // --- stop: close all three, swap back to USDC ---
  const stop = await ownerAction('stop')
  const f3 = await funding()
  const end = await mix()
  const volatileDust = end.per.every((x) => x.value < 20_000n)
  check(!f3.active && f3.positions.length === 0 && volatileDust, `after stop: inactive, no positions, volatile left ${end.per.map((x) => `${x.b} ${x.value}`).join(', ')} USDC units; USDC ${f3.usdc} (${stop.txHash})`)
  const usdcAfter = BigInt(f3.usdc)
  // The activation's gas reserve swap leaves as ETH, not a cost of the round trip: counted out by the amount it names.
  check(usdcAfter > DEPOSIT - WITHDRAW - reserveUsdc - 200_000n, `Safe holds ${usdcAfter} USDC units after the round trip (deposit ${DEPOSIT} - withdraw ${WITHDRAW} - gas reserve ${reserveUsdc}, costs within 0.2 USDC)`)
  const stats = enginePort.stats()
  check(stats.rejectedLabMethods === 0, `operator made ${stats.forwarded} RPC calls, 0 anvil_/evm_ methods`)
  log(`RESULT PASS: ${m.text}`)
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
} finally {
  await cleanup()
}
process.exit(process.exitCode ?? 0)
