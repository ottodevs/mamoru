// otto/mamoru#618 (spec 020 H-01, H-05 to H-07, H-09): the life of an account on `70 / 30`, with the live operator on an
// anvil fork of Base (chain id 8453) and the contracts that are live there.
//   a v8 account in both pools and the vault -> its owner signs the change to v9 (one transaction) -> nothing is bought until
//   the choice is served -> the pools emptied, 30 % bought once, the rest in the vault (H-01) -> a restart and the same choice
//   again (H-04), a deposit (H-05), a withdrawal (H-06) -> `100% vault` sells it all, `70 / 30` again buys it back (H-07) ->
//   a Stop leaves USDC only, in one signature (H-09).
//
// RPC: E2E_RPC_URL, a public node when unset (e2e-env.ts). Run: bun run e2e:all hold
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseAbi, toHex, type Hex } from 'viem'
import type { AccountContext, FundingView, OpView, OwnerSignature, OwnerTxToSign, TransferPlan } from '@mamoru/domain'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { P256_N } from '@mamoru/account/live'
import { buildStrategyMove } from '@mamoru/account/strategy-move'
import { webAuthnSigner } from '@mamoru/account/safe'
import { settingsResponseSignature } from '@mamoru/operator-auth'
import { canonicalSettingsJson, ENGINE_SETTINGS_TEMPLATES, type EngineSettings } from '@mamoru/policy'
import { address, baseRegistry } from '@mamoru/registry'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startEnginePort, startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { bootOperator } from '../src/boot.ts'
import { readSafe } from '../src/chain.ts'
import { DEPOSIT_CONFIRM_SECONDS } from '../src/deposits.ts'
import type { EngineSettingsSource, SettingsVersion } from '../src/engine-settings.ts'
import { DEFAULT_SPONSOR, SPONSOR_BOUNDS, type SponsorPolicy } from '../src/sponsorship.ts'
import { signedCall, warmPrepare } from './e2e-client.ts'
import { e2eBaseEnv } from './e2e-env.ts'
import { catchUpClock, depositUsdc, forkUpstreamArgs, fundUsdc, settledForkArgs, withoutOldLogs } from './fork-funding.ts'

e2eBaseEnv({ livePolicy: true })
const DEPOSIT = 200_000_000n
const MORE = 50_000_000n
const V9 = 'conservador-live-v9'
/** The vault deposit floor of v8 as the engine runs it (1 USDC): less than this may wait outside. */
const FLOOR = 1_000_000n
const SINK = '0x000000000000000000000000000000000000dEaD' as const
const VAULTS = ['vault:gtUSDCp', 'vault:waBasUSDC'] as const
const vaultAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function convertToAssets(uint256) view returns (uint256)'])
const t0 = Date.now()
const log = (m: string) => console.log(`[e2e-hold +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`)
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`E2E FAILED: ${what}`)
  log(`ok  ${what}`)
}

// --- fork -----------------------------------------------------------------
const proxy = startForkProxy('RPC_URL', { chainId: 8453 })
const upstream = withoutOldLogs(proxy.url)
const portProbe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('') })
const port = portProbe.port as number
portProbe.stop(true)
const argv = ['--fork-url', upstream.url, '--no-storage-caching', ...(await settledForkArgs(upstream.url)), ...forkUpstreamArgs(), '--chain-id', '8453', '--host', '127.0.0.1', '--port', String(port), '--slots-in-an-epoch', '1', '--block-time', '1', '--no-request-size-limit']
assertNoKeyInArgv(argv, ['RPC_URL', 'BASE_RPC_URL'])
const dir = mkdtempSync(join(tmpdir(), 'mamoru-operator-e2e-hold-'))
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
let open = false
const worker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch() {
    if (!served) return new Response('down', { status: 500 })
    const text = JSON.stringify({ ...served, betaAccounts: [], flags: { base_v8: true, strategies: open }, scopedFlags: { base_v8: null, strategies: null }, servedAt: new Date().toISOString() })
    return new Response(text, { status: 200, headers: { 'x-mamoru-sig': await settingsResponseSignature(secret, text, Math.floor(Date.now() / 60_000)) } })
  },
})
const version = (id: number, settings: EngineSettings, accountKeys: string[] | null): SettingsVersion => ({ id, env: 'prod', accountKeys, template: `t${id}`, settings, hash: createHash('sha256').update(canonicalSettingsJson(settings)).digest('hex'), createdAt: new Date().toISOString() })
/** A cap of 1,000 USDC: at the default of 100 the day's limit of the hold session (60 %) would spread this run over days. */
const VERSIONS = [version(1, ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!, null)]

let stopOperator = () => {}
const cleanup = async () => {
  stopOperator()
  worker.stop(true)
  enginePort.stop()
  anvil.kill()
  await anvil.exited
  upstream.stop()
  proxy.stop()
}

try {
  log(`fork of Base at block ${await lab.client.getBlockNumber()}, chain ${await lab.client.getChainId()}`)
  await catchUpClock(lab)
  const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
  const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
  const saltNonce = BigInt(Date.now())
  const ctx: AccountContext = {
    accountKey: `e2e-hold-${saltNonce}`,
    chainId: 8453,
    address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
    owners,
    saltNonce: saltNonce.toString(),
    passkey: { credentialId: 'e2e', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
  }
  await fundUsdc(lab, address('USDC', baseRegistry), ctx.address, DEPOSIT)

  process.env.MAMORU_LIVE = '1'
  process.env.MAMORU_HEAD_LAG = '0'
  const stateDir = join(dir, 'state')
  const boot = async () => {
    const o = await bootOperator({ httpIdleTimeoutSec: 0, blockTimeMs: 1_000, rpcUrl: enginePort.url, secret, stateDir, port: 0, reviewMs: 2_000, waitBlockMs: 1_100, policyId: 'conservador-live-v2', settingsUrl: `http://127.0.0.1:${worker.port}/` })
    stopOperator = o.stop
    await lab.setBalance(o.operator.relayer.address, 10n ** 18n)
    // The fork quotes a gas price ~100x Base's: the change (~11M gas) is over the default daily budget there, as in e2e-v4.
    ;(o.operator.cfg as { sponsor?: SponsorPolicy }).sponsor = { ...DEFAULT_SPONSOR, weiPerDay: SPONSOR_BOUNDS.weiPerDay[1] }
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
  /** `ready`: one prepared before. A second one left unsigned would hold the reviews until it expires. */
  async function ownerAction(kind: 'activate' | 'transfer' | 'stop' | 'strategy-move', body?: unknown, ready?: { status: number; json: OwnerTxToSign }): Promise<void> {
    const prep = ready ?? (await call<OwnerTxToSign | TransferPlan>('POST', `${kind}/prepare`, body))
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
  const serveChoice = (id: number, strategy: 'policy' | 'vault' | null) =>
    serve({ versions: VERSIONS, strategies: strategy ? { [ctx.accountKey]: { id, env: 'prod', strategy, policyId: strategy === 'policy' ? V9 : null, approvedAt: new Date().toISOString() } } : {} })
  await serveChoice(0, null)
  await warmPrepare(op.operator, () => op.operator.prepareActivate(ctx))
  await ownerAction('activate')
  const policy = () => op.operator.authorizationsSnapshot()[0]!.policyId
  check(policy() === 'conservador-live-v8', `it runs ${policy()}`)
  await until_('the engine invested in both pools and the vault', (h) => h.pools.length >= 2 && h.lent > 60_000_000n)

  type Held = Awaited<ReturnType<typeof held>>
  /** The cbBTC in USDC, at the pool's price now. */
  const worth = async (cbbtc: bigint) => {
    const [sqrt] = await lab.client.readContract({ address: address('pool:USDC/cbBTC/500', baseRegistry), abi: parseAbi(['function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint8, bool)']), functionName: 'slot0' })
    return (cbbtc << 192n) / (sqrt * sqrt)
  }
  const share = async (h: Held) => {
    const btc = await worth(h.cbbtc)
    return Number((btc * 10_000n) / (btc + h.usdc + h.lent))
  }
  const book = () => (op.operator as unknown as { store: { state: { accounts: Record<string, { holdBook?: { row: number; doubt?: { why: string }; open?: { due: string; added: { usdc: string }[] } } }> } } }).store.state.accounts[ctx.accountKey]!.holdBook
  const believed = (what: string) => check(!!book() && !book()!.doubt, `${what}: the book is believed${book()?.doubt ? `, not: ${book()!.doubt!.why}` : ''}`)
  /** cbBTC under 25 units is dust (0.05 USDC at 200,000); so is WETH under 0.05 USDC at 10,000. */
  const settled = (h: Held) => h.pools.length === 0 && h.weth < 5_000_000_000_000n && h.usdc < FLOOR
  const holding = (h: Held) => settled(h) && h.cbbtc > 1_000n

  // --- the way in: one signature, offered only with the flag on --------------------------
  const closed = await call<{ code: string }>('POST', 'strategy-move/prepare', { policyId: V9 })
  check(closed.status === 409 && closed.json.code === 'STRATEGY_NOT_OFFERED', 'H-12: with the flag off it is not offered')
  open = true
  await serveChoice(0, null)
  const prep = await call<OwnerTxToSign>('POST', 'strategy-move/prepare', { policyId: V9 })
  if (prep.status !== 200) throw new Error(`E2E FAILED: strategy-move/prepare ${prep.status} ${JSON.stringify(prep.json)}`)
  check(buildStrategyMove(prep.json.strategyMove!, baseRegistry).safeTxHash === prep.json.safeTxHash, 'the shared builder gives the hash the owner signs')
  for (const line of prep.json.summary) log(`     ${line}`)
  await ownerAction('strategy-move', { policyId: V9 }, prep)
  check(policy() === V9, `it runs ${policy()}`)
  const early = await until_('v9 leaves the pools', (h) => h.pools.length === 0)
  await reviews(5)
  check((await held()).cbbtc <= early.cbbtc, 'HB-08: with no choice served, nothing is bought')

  // --- H-01: the choice is served ------------------------------------------------------
  await serveChoice(1, 'policy')
  // The pools leave some cbBTC of their own: it is there from the first look, so the end is the amount fixed being bought.
  const h01 = await until_('H-01: no position, no WETH, no USDC waiting, the amount fixed is bought', (h) => holding(h) && h.cbbtc > early.cbbtc && !!book()?.open)
  await reviews(5)
  const at = await share(await held())
  check(Math.abs(at - 3_000) <= 100, `H-01: ${at / 100} % in cbBTC`)
  check((await held()).cbbtc === h01.cbbtc, 'H-01: bought once')
  believed('H-01')

  // --- H-04: a restart, and the same choice again ----------------------------------------
  const due = book()!.open!.due
  stopOperator()
  op = await boot()
  await serveChoice(2, 'policy')
  await reviews(5)
  check((await held()).cbbtc === h01.cbbtc && book()!.open!.due === due && book()!.row === 2, 'H-04: a restart and the same choice again fix no new amount')
  believed('H-04')

  // --- H-05: a deposit ---------------------------------------------------------------------
  const was = await held()
  await depositUsdc(lab, address('USDC', baseRegistry), ctx.address, MORE)
  // Kept aside while a reorg could still drop it, and the vault gets the rest meanwhile.
  const young = await until_('H-05: the vault has its part, and the rest waits', (h) => h.lent > was.lent + (MORE * 68n) / 100n, 600_000)
  check(young.cbbtc === was.cbbtc && young.usdc > (MORE * 29n) / 100n, `H-05: ${young.usdc} USDC waits for the deposit to be final`)
  await lab.rpc('anvil_mine', [toHex(DEPOSIT_CONFIRM_SECONDS + 20)])
  const h05 = await until_('H-05: the deposit is placed', (h) => settled(h) && h.cbbtc > was.cbbtc, 600_000)
  const bought = await worth(h05.cbbtc - was.cbbtc)
  check(bought > (MORE * 29n) / 100n && bought < (MORE * 31n) / 100n, `H-05: ${bought} of ${MORE} went to cbBTC`)
  check(h05.lent > was.lent + (MORE * 68n) / 100n, 'H-05: the rest went to the vault')
  await reviews(5)
  check((await held()).cbbtc === h05.cbbtc, 'H-05: counted once')

  // --- H-06: a withdrawal of a fifth ----------------------------------------------------------
  const total = h05.usdc + h05.lent + (await worth(h05.cbbtc))
  const sink = await lab.balanceOf('USDC', SINK)
  await ownerAction('transfer', { to: SINK, amountUsdc: (total / 5n).toString() })
  check((await lab.balanceOf('USDC', SINK)) - sink === total / 5n, `H-06: ${total / 5n} USDC arrived`)
  const h06 = await until_('H-06: what is left is placed', settled, 300_000)
  const sold = Number(((h05.cbbtc - h06.cbbtc) * 10_000n) / h05.cbbtc)
  check(sold >= 2_000 && sold <= 2_300, `H-06: ${sold / 100} % of the cbBTC sold`)
  await reviews(5)
  check((await held()).cbbtc === h06.cbbtc, 'H-06: nothing is bought back')
  believed('H-06')

  // --- H-07: `100% vault`, and `70 / 30` again -------------------------------------------------
  await serveChoice(3, 'vault')
  await until_('H-07: `100% vault` sells all the cbBTC', (h) => settled(h) && h.cbbtc < 25n)
  await serveChoice(4, 'policy')
  const h07 = await until_('H-07: `70 / 30` again buys it back', holding)
  const again = await share(h07)
  check(Math.abs(again - 3_000) <= 100, `H-07: ${again / 100} % in cbBTC`)
  believed('H-07')

  // --- H-09: Stop ---------------------------------------------------------------------------------
  await ownerAction('stop')
  const end = await held()
  log(show(end))
  check(end.cbbtc === 0n && end.weth === 0n && end.lent === 0n && end.pools.length === 0 && end.usdc > (total * 78n) / 100n, `H-09: USDC only, in one signature: ${end.usdc}`)
  check(enginePort.stats().rejectedLabMethods === 0, 'operator used no anvil_/evm_ methods')
  log('RESULT PASS')
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
} finally {
  await cleanup()
}
process.exit(process.exitCode ?? 0)
