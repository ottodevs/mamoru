// otto/mamoru#617 (spec 019 S-01 to S-04): the live operator on an anvil fork of Base (chain id 8453) moves a real v8
// Safe to `100% vault` when its owner chooses it, keeps it there, and buys nothing when it cannot tell what was chosen.
//   activate (conservador-live-v8) -> the engine invests in both pools and the vault -> the app Worker (a fake one, signing
//   as the real one) serves the choice -> every position closed, WETH and cbBTC sold, the USDC in the vault (S-01) ->
//   a version for everybody, a canary and the local file at the whole volatile weight (S-02) -> a Worker without the
//   field, and a restart with the Worker down (S-03) -> a restart with no file and no Worker: a deposit waits, nothing is
//   redeemed or bought, and a withdrawal completes (S-04) -> as a control, the same operator, told that nobody chose, buys.
// The contracts are the ones live on Base (MamoruActionPolicyV3 from the registry, the vaults, the pools).
//
// RPC: E2E_RPC_URL, a public node when unset (e2e-env.ts). Run: bun run e2e:all strategy
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAbi, toHex, type Hex } from 'viem'
import type { AccountContext, FundingView, OpView, OwnerSignature, OwnerTxToSign, TransferPlan } from '@mamoru/domain'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { P256_N } from '@mamoru/account/live'
import { webAuthnSigner } from '@mamoru/account/safe'
import { settingsResponseSignature } from '@mamoru/operator-auth'
import { canonicalSettingsJson, DEFAULT_ENGINE_SETTINGS, type EngineSettings } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startEnginePort, startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { bootOperator } from '../src/boot.ts'
import { readSafe } from '../src/chain.ts'
import { type EngineSettingsSource, LOCAL_OVERRIDE_FILE, type SettingsVersion } from '../src/engine-settings.ts'
import { signedCall, warmPrepare } from './e2e-client.ts'
import { e2eBaseEnv } from './e2e-env.ts'
import { catchUpClock, forkUpstreamArgs, fundUsdc, settledForkArgs } from './fork-funding.ts'

e2eBaseEnv({ livePolicy: true })
const DEPOSIT = 60_000_000n
const MORE = 5_000_000n
/** The vault deposit floor of v8 as the engine runs it (1 USDC): less than this may wait outside. */
const FLOOR = 1_000_000n
const SINK = '0x000000000000000000000000000000000000dEaD' as const
const VAULTS = ['vault:gtUSDCp', 'vault:waBasUSDC'] as const
const vaultAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function convertToAssets(uint256) view returns (uint256)'])
const t0 = Date.now()
const log = (m: string) => console.log(`[e2e-strategy +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`)
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`E2E FAILED: ${what}`)
  log(`ok  ${what}`)
}

// --- fork -----------------------------------------------------------------
const proxy = startForkProxy('RPC_URL', { chainId: 8453 })
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
const port = portProbe.port as number
portProbe.stop(true)
const argv = ['--fork-url', proxy.url, '--no-storage-caching', ...(await settledForkArgs(proxy.url)), ...forkUpstreamArgs(), '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--slots-in-an-epoch', '1', '--block-time', '1', '--no-request-size-limit']
assertNoKeyInArgv(argv, ['RPC_URL', 'BASE_RPC_URL'])
const dir = mkdtempSync(join(tmpdir(), 'mamoru-operator-e2e-strategy-'))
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

// --- the app Worker: what it serves is `served`, null for down -----------------
const secret = randomBytes(32).toString('hex')
type Served = { versions: SettingsVersion[]; strategies?: Record<string, unknown> }
let served: Served | null = { versions: [], strategies: {} }
const worker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch() {
    if (!served) return new Response('down', { status: 500 })
    const text = JSON.stringify({ ...served, betaAccounts: [], flags: { base_v8: true }, scopedFlags: { base_v8: null }, servedAt: new Date().toISOString() })
    return new Response(text, { status: 200, headers: { 'x-mamoru-sig': await settingsResponseSignature(secret, text, Math.floor(Date.now() / 60_000)) } })
  },
})
const version = (id: number, settings: EngineSettings, accountKeys: string[] | null): SettingsVersion => ({ id, env: 'prod', accountKeys, template: `t${id}`, settings, hash: createHash('sha256').update(canonicalSettingsJson(settings)).digest('hex'), createdAt: new Date().toISOString() })
const VOLATILE_ON: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 10_000 } }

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
    accountKey: `e2e-strategy-${saltNonce}`,
    chainId: 8453,
    address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
    owners,
    saltNonce: saltNonce.toString(),
    passkey: { credentialId: 'e2e', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
  }
  const fund = (amount: bigint) => fundUsdc(lab, address('USDC', baseRegistry), ctx.address, amount)
  await fund(DEPOSIT)

  process.env.MAMORU_LIVE = '1'
  process.env.MAMORU_HEAD_LAG = '0'
  const stateDir = join(dir, 'state')
  const boot = async () => {
    const o = await bootOperator({ httpIdleTimeoutSec: 0, blockTimeMs: 1_000, rpcUrl: enginePort.url, secret, stateDir, port: 0, reviewMs: 2_000, waitBlockMs: 1_100, policyId: 'conservador-live-v2', settingsUrl: `http://127.0.0.1:${worker.port}/` })
    stopOperator = o.stop
    await lab.setBalance(o.operator.relayer.address, 10n ** 18n)
    return o
  }
  let op = await boot()
  /** The Worker serves `next`, and the operator pulls it now instead of within the minute. */
  const serve = async (next: Served | null) => {
    served = next
    const settings = op.operator.cfg.settings as EngineSettingsSource
    await settings.pull()
    if (next && settings.status().lastError) throw new Error(`E2E FAILED: the operator refused the settings: ${settings.status().lastError}`)
    return settings.status()
  }

  const header = Buffer.from(JSON.stringify(ctx)).toString('base64url')
  const call = <T>(method: 'GET' | 'POST', path: string, body?: unknown) => signedCall<T>(op.url, secret, method, `/api/accounts/${ctx.accountKey}/${path}`, header, body)
  const ops = async () => (await call<{ ops: OpView[] }>('GET', 'ops')).json.ops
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
  async function ownerAction(kind: 'activate' | 'transfer', body?: unknown): Promise<void> {
    const prep = await call<OwnerTxToSign | TransferPlan>('POST', `${kind}/prepare`, body)
    if (prep.status !== 200) throw new Error(`E2E FAILED: ${kind}/prepare ${prep.status} ${JSON.stringify(prep.json)}`)
    const res = await call<OpView>('POST', kind, browserSign('ownerTx' in prep.json ? prep.json.ownerTx : prep.json))
    if (res.status !== 200) throw new Error(`E2E FAILED: ${kind} ${res.status} ${JSON.stringify(res.json)}`)
    for (const until = Date.now() + 600_000; ; ) {
      const o = (await ops()).find((x) => x.opId === res.json.opId)
      if (o?.state === 'confirmed' || o?.state === 'failed') return check(o.state === 'confirmed', `owner ${kind} confirmed`)
      if (Date.now() > until) throw new Error(`E2E FAILED: owner ${kind} still ${o?.state}`)
      await Bun.sleep(1_000)
    }
  }

  // --- what the account holds, read on chain ------------------------------------
  const lent = async () => {
    let sum = 0n
    for (const v of VAULTS) {
      const at = address(v, baseRegistry)
      const shares = await lab.client.readContract({ address: at, abi: vaultAbi, functionName: 'balanceOf', args: [ctx.address] })
      if (shares > 0n) sum += await lab.client.readContract({ address: at, abi: vaultAbi, functionName: 'convertToAssets', args: [shares] })
    }
    return sum
  }
  const held = async () => ({
    pools: (await readSafe(lab.client, ctx.address, baseRegistry)).positions.filter((p) => p.liquidity > 0n).map((p) => p.pool as string).sort(),
    usdc: await lab.balanceOf('USDC', ctx.address),
    weth: await lab.balanceOf('WETH', ctx.address),
    cbbtc: await lab.balanceOf('cbBTC', ctx.address),
    lent: await lent(),
  })
  const show = (h: Awaited<ReturnType<typeof held>>) => `pools [${h.pools.join(', ')}], USDC ${h.usdc}, WETH ${h.weth}, cbBTC ${h.cbbtc}, lent ${h.lent}`
  /** Under 0.05 USDC of either token (WETH at 10,000 USD, cbBTC at 200,000): the dust its op is not worth selling. */
  const noToken = (h: Awaited<ReturnType<typeof held>>) => h.weth < 5_000_000_000_000n && h.cbbtc < 25n
  async function until_(what: string, done: (h: Awaited<ReturnType<typeof held>>) => boolean, timeoutMs = 900_000) {
    for (const until = Date.now() + timeoutMs; ; ) {
      const h = await held()
      if (done(h)) {
        log(show(h))
        check(true, what)
        return h
      }
      if (Date.now() > until) throw new Error(`E2E FAILED: ${what}: ${show(h)}; ${JSON.stringify((await ops()).slice(-8).map((o) => `${o.opId}:${o.state}:${o.code ?? ''}`))}`)
      await Bun.sleep(3_000)
    }
  }
  const engineOps = async () => (await ops()).filter((o) => o.opId.startsWith('eng-'))
  const step = (o: OpView) => `${o.step ?? o.kind}`
  /** At least `n` more reviews, none of them failed: silence is then a decision, not an engine that stopped. */
  async function reviews(n: number): Promise<string | null> {
    const seen = () => op.operator.engineHealthSnapshot()[0]!
    const from = seen().reviewsLastHour
    for (const until = Date.now() + 300_000; seen().reviewsLastHour < from + n; ) {
      if (Date.now() > until) throw new Error(`E2E FAILED: the engine stopped reviewing: ${JSON.stringify(seen())}`)
      await Bun.sleep(1_000)
    }
    return seen().lastDecisionCode
  }

  // --- a v8 account invested in both pools and the vault ---------------------------
  await warmPrepare(op.operator, () => op.operator.prepareActivate(ctx))
  await ownerAction('activate')
  check((await call<FundingView>('GET', 'funding')).json.active, 'the account is active')
  const policy = () => op.operator.authorizationsSnapshot()[0]!.policyId
  check(policy() === 'conservador-live-v8', `it runs ${policy()}`)
  const invested = await until_('the engine invested in both pools and the vault', (h) => h.pools.length >= 2 && h.lent > 20_000_000n)

  // --- S-01: the owner chooses `100% vault` ------------------------------------------
  const before = new Set((await engineOps()).map((o) => o.opId))
  const chosen = { [ctx.accountKey]: { id: 1, env: 'prod', strategy: 'vault', policyId: null, approvedAt: new Date().toISOString() } }
  await serve({ versions: [], strategies: chosen })
  const report = () => op.operator.authorizationsSnapshot()[0]!.strategy!
  check(report().runs === 'vault' && !report().choice!.kept && !report().finished, 'S-01: the report says vault, served, not finished')
  // S-09: what runs for the choice carries it, so History folds it into one entry.
  const tagged = async () => (await engineOps()).filter((o) => o.choice)
  for (const until = Date.now() + 300_000; !(await tagged()).length; await Bun.sleep(500)) if (Date.now() > until) throw new Error('E2E FAILED: S-09: no operation carries the choice')
  check((await tagged()).every((o) => !before.has(o.opId) && o.choice!.id === 1 && o.choice!.running === true && !o.choice!.done), 'S-09: the first step carries the choice, and says the engine is on it')
  const inVault = (h: Awaited<ReturnType<typeof held>>) => h.pools.length === 0 && noToken(h) && h.usdc < FLOOR
  const moved = await until_('S-01: no position, no token above dust, the USDC in the vault', inVault)
  check(moved.lent > (invested.lent * 3n) / 2n, `S-01: ${moved.lent} lent, ${invested.lent} before`)
  await until_('S-01: the report says finished', () => report().finished)
  const steps = (await engineOps()).filter((o) => !before.has(o.opId) && o.state === 'confirmed').map(step)
  log(`S-01 steps: ${steps.join(', ')}`)
  const run = await tagged()
  // One review under way when the choice came may still have sent an operation of its own, before the first step.
  check(run.length > 1 && (await engineOps()).slice(-run.length).every((o) => o.choice?.id === 1 && o.choice.done === true && !o.choice.running), 'S-09: from the first step on every operation carries the choice, and says it is done')
  check(!steps.some((s) => ['enter_mint', 'increase_liquidity', 'rerange', 'bridge_out', 'vault_redeem'].includes(s)), 'S-01: only ways out of the pools and into the vault')

  // --- S-02 and S-03: nothing the settings or the Worker do takes it back ----------------
  async function stays(label: string): Promise<void> {
    const was = await lent()
    await fund(MORE)
    const h = await until_(`${label}: a deposit goes to the vault`, (x) => inVault(x) && x.lent > was + MORE - FLOOR, 300_000)
    await reviews(5)
    check(inVault(await held()) && h.lent > was, `${label}: still in the vault five reviews later`)
  }
  await serve({ versions: [version(1, VOLATILE_ON, null)], strategies: chosen })
  await stays('S-02 a version for everybody')
  check((await tagged()).length === run.length && !(await engineOps()).at(-1)!.choice, 'S-09: what a later deposit lends is not a step')
  const both = [version(1, VOLATILE_ON, null), version(2, VOLATILE_ON, [ctx.accountKey])]
  check((await serve({ versions: both, strategies: chosen })).versions.length === 2, 'the canary is in force')
  await stays('S-02 a canary')
  writeFileSync(join(stateDir, LOCAL_OVERRIDE_FILE), JSON.stringify(VOLATILE_ON))
  check((await serve({ versions: both, strategies: chosen })).source === 'local', 'the local file is in force')
  await stays('S-02 the local file')
  rmSync(join(stateDir, LOCAL_OVERRIDE_FILE))
  check((await serve({ versions: both })).strategies.problem === 'list not served', 'the Worker does not serve the field')
  check(report().choice!.kept && report().finished, 'S-03: the report says the choice is kept, and still finished')
  await stays('S-03 a Worker without the field')
  stopOperator()
  served = null
  op = await boot()
  await stays('S-03 a restart with the Worker down')
  check(report().choice!.kept && report().runs === 'vault' && report().finished, 'S-03: finished outlives the restart')

  // --- S-04: a new start that knows nothing ------------------------------------------------
  stopOperator()
  rmSync(join(stateDir, 'engine-settings.json'))
  op = await boot()
  check((op.operator.cfg.settings as EngineSettingsSource).status().strategies.known === false, 'S-04: the operator knows no choice')
  check(report().runs === 'unknown' && report().choice === null, 'S-04: the report says unknown')
  const quiet = await held()
  const opsThen = (await engineOps()).length
  await fund(20_000_000n)
  const code = await reviews(10)
  const after = await held()
  log(`${show(after)}; last decision ${code}`)
  check(after.pools.length === 0 && noToken(after), 'S-04: nothing is bought')
  check(after.lent >= quiet.lent, 'S-04: nothing is redeemed from the vault')
  check((await engineOps()).slice(opsThen).every((o) => step(o) === 'vault_deposit'), 'S-04: no engine operation but a loan')
  const sink = await lab.balanceOf('USDC', SINK)
  const out = after.usdc + 2_000_000n
  await ownerAction('transfer', { to: SINK, amountUsdc: out.toString() })
  check((await lab.balanceOf('USDC', SINK)) - sink === out, `S-04: a withdrawal of ${out}, part of it from the vault, completes`)

  // --- control: the same operator, told that nobody chose, buys ------------------------------
  await serve({ versions: [], strategies: {} })
  // Up to the purchase: the mint after it may wait for the cbBTC session's own budget, part of it spent by the first entry.
  await until_('control: with no choice the same account redeems from the vault and buys', (h) => !noToken(h))
  check(enginePort.stats().rejectedLabMethods === 0, 'operator used no anvil_/evm_ methods')
  log('RESULT PASS')
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
} finally {
  await cleanup()
}
process.exit(process.exitCode ?? 0)
