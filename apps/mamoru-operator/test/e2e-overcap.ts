// E2E of a deposit over the cap (otto/mamoru#4): the owner arms with 0 USDC, 101.92 USDC lands, the operator holds the
// approval and reports DEPOSIT_OVER_CAP instead of starting, the owner withdraws the excess from the still undeployed Safe, then starts.
// Same harness as e2e-armed.ts: the live operator on an anvil fork of Base that keeps chain id 8453.
// The upstream RPC comes from the environment only (E2E_RPC_URL, else a public Base node; see e2e-env.ts)
// and reaches anvil through a loopback proxy; the operator talks to anvil through the engine port, which
// refuses anvil_* methods. Blocks advance by themselves (--block-time 1), so the operator runs unchanged.
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { getAddress, toHex } from 'viem'
import type { AccountContext, FundingView, OpView, OwnerSignature, OwnerTxToSign, TransferPlan } from '@mamoru/domain'
import { baseRegistry, address, erc20Abi } from '@mamoru/registry'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { LIVE_CAP_USDC, P256_N } from '@mamoru/account/live'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startEnginePort, startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { WHALE } from '../../../packages/scenarios/fixtures/world.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { bootOperator } from '../src/boot.ts'
import { signedCall } from './e2e-client.ts'
import { catchUpClock, forkUpstreamArgs, settledForkArgs } from './fork-funding.ts'
import { e2eBaseEnv } from './e2e-env.ts'

// otto/mamoru#450: never the live operator's env or provider; the live policy contracts set explicitly.
e2eBaseEnv({ livePolicy: true })

const DEPOSIT = 101_920_000n
const EXCESS = DEPOSIT - LIVE_CAP_USDC
const RECIPIENT = getAddress(`0x${'c0ffee'.padStart(40, '0')}`)
const POLICY = process.env.MAMORU_POLICY ?? 'conservador-live-v2'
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
  log(`counterfactual Safe ${ctx.address}, empty`)

  // --- operator, live on "8453" ------------------------------------------------
  process.env.MAMORU_LIVE = '1'
  process.env.MAMORU_HEAD_LAG = '0' // anvil is one node
  const secret = randomBytes(32).toString('hex')
  const op = await bootOperator({ httpIdleTimeoutSec: 0, blockTimeMs: 1_000, rpcUrl: enginePort.url, secret, stateDir: join(dir, 'state'), port: 0, reviewMs: 2_000, waitBlockMs: 1_100, policyId: POLICY })
  stopOperator = () => op.stop()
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
  async function ownerAction(kind: 'activate' | 'transfer' | 'stop', prepareBody?: unknown): Promise<OpView> {
    const prep = await call<OwnerTxToSign | TransferPlan>('POST', `${base}/${kind}/prepare`, prepareBody)
    if (prep.status !== 200) throw new Error(`E2E FAILED: ${kind}/prepare ${prep.status} ${JSON.stringify(prep.json)}`)
    const tx = 'ownerTx' in prep.json ? prep.json.ownerTx : prep.json
    if ('reduce' in prep.json) log(`transfer plan reduce ${JSON.stringify(prep.json.reduce)}`)
    log(`${kind} to sign: ${tx.summary.join(' | ')}`)
    const res = await call<OpView>('POST', `${base}/${kind}`, browserSign(tx))
    if (res.status !== 200) throw new Error(`E2E FAILED: ${kind} ${res.status} ${JSON.stringify(res.json)}`)
    return waitOp(res.json.opId, `owner ${kind}`)
  }

  const usdcOf = (who: `0x${string}`) => lab.client.readContract({ address: address('USDC', baseRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [who] })
  const f0 = await funding()
  check(!f0.deployed && f0.usdc === '0' && !f0.active && !f0.overCap && f0.capUsdc === LIVE_CAP_USDC.toString(), `funding before arming: not deployed, 0 USDC, cap ${f0.capUsdc}, no over-cap report`)

  // --- arm, then a deposit over the cap lands --------------------------------------
  // No warmPrepare here (otto/mamoru#478): each prepare draws a new session key, so the fork slots it reads are new
  // every time. Measured 4 Dec on the public Base node: the unsigned warm-up read 3416 slots in 381 s and the signed
  // prepare after it still read 3316 in 370 s, about 3% saved for one more prepare. The e2e operator has no idle
  // timeout and signedCall waits as long (#449), so the signed prepare runs cold here.
  const prep = await call<OwnerTxToSign>('POST', `${base}/activate/prepare`)
  const armed = await call<OpView>('POST', `${base}/activate`, browserSign(prep.json))
  check(armed.status === 200 && armed.json.code === 'ARMED', 'activation armed with 0 USDC')
  await lab.whaleTransfer('USDC', WHALE, ctx.address, DEPOSIT)
  log(`Safe funded with ${DEPOSIT} USDC units, cap ${LIVE_CAP_USDC}`)
  // Since 46f6b26e (4 Oct) an armed approval over the cap is kept, waiting, with the amounts on its op: the owner's
  // signature is not the operator's to drop (it runs if the cap is raised, or ends when the owner moves the Safe nonce).
  const until = Date.now() + 60_000
  let refused: OpView | undefined
  for (;;) {
    refused = (await ops()).find((o) => o.opId === armed.json.opId)
    if (refused && (refused.amountUsdc === DEPOSIT.toString() || refused.state !== 'proposed')) break
    if (Date.now() > until) throw new Error(`E2E FAILED: armed op never reported the deposit over the cap: ${JSON.stringify(refused)}`)
    await Bun.sleep(1_000)
  }
  check(refused.state === 'proposed' && refused.code === 'ARMED' && refused.amountUsdc === DEPOSIT.toString() && refused.capUsdc === LIVE_CAP_USDC.toString(), `the armed op waits over the cap, with the amounts: ${JSON.stringify(refused)}`)
  const f1 = await funding()
  check(!f1.deployed && !f1.active && f1.usdc === DEPOSIT.toString(), 'the Safe was not deployed and the engine did not start; the deposit is untouched')
  check(f1.overCap?.code === 'DEPOSIT_OVER_CAP' && f1.overCap.excessUsdc === EXCESS.toString(), `funding reports ${JSON.stringify(f1.overCap)}`)
  const again = await call<{ code: string; error: string }>('POST', `${base}/activate/prepare`)
  check(again.status === 409 && again.json.code === 'DEPOSIT_OVER_CAP', `Start is refused before signing: ${again.json.error}`)

  // --- a forged owner signature costs the relayer nothing ------------------------------
  const relayerNonce = () => lab.client.getTransactionCount({ address: op.operator.relayer.address })
  const sentBefore = await relayerNonce()
  const forgedPlan = await call<TransferPlan>('POST', `${base}/transfer/prepare`, { to: RECIPIENT, amountUsdc: EXCESS.toString() })
  const thief = new SoftwarePasskey(PASSKEY_SCALARS.a2)
  const stolen = thief.assert(forgedPlan.json.ownerTx.safeTxHash)
  const forged = await call<{ code: string }>('POST', `${base}/transfer`, {
    prepareId: forgedPlan.json.ownerTx.prepareId,
    authenticatorData: Buffer.from(stolen.authenticatorData.slice(2), 'hex').toString('base64url'),
    clientDataJSON: Buffer.from(stolen.clientDataJSON).toString('base64url'),
    signature: Buffer.from(der(stolen.r, stolen.s)).toString('base64url'),
  })
  check(forged.status === 400 && forged.json.code === 'BAD_SIGNATURE', 'a transfer signed by another passkey is refused')
  check((await relayerNonce()) === sentBefore && !(await funding()).deployed, 'the relayer sent nothing for it and the Safe is still undeployed')

  // --- the owner withdraws the excess from the undeployed Safe ----------------------
  const before = await usdcOf(RECIPIENT)
  const transfer = await ownerAction('transfer', { to: RECIPIENT, amountUsdc: EXCESS.toString() })
  check((await usdcOf(RECIPIENT)) - before === EXCESS, `the recipient received exactly ${EXCESS} USDC units (tx ${transfer.txHash})`)
  const f2 = await funding()
  check(f2.deployed && !f2.active && f2.usdc === LIVE_CAP_USDC.toString() && !f2.overCap, `after the withdraw: Safe deployed, ${f2.usdc} USDC, engine off, no over-cap report`)

  // --- now Start works ----------------------------------------------------------------
  const activate = await ownerAction('activate')
  const f3 = await funding()
  check(f3.active && BigInt(f3.eth) >= BigInt(f3.gasReserveWei), `engine active after Start at the cap (tx ${activate.txHash})`)

  // --- and the owner can stop ------------------------------------------------------------
  const stop = await ownerAction('stop')
  const f4 = await funding()
  check(!f4.active && f4.positions.length === 0, `after stop: inactive, no positions, USDC ${f4.usdc}`)

  const stats = enginePort.stats()
  check(stats.rejectedLabMethods === 0, `operator made ${stats.forwarded} RPC calls, 0 anvil_/evm_ methods`)
  log(`RESULT PASS: over-cap held ${refused.opId}, excess out ${transfer.txHash}, start ${activate.txHash}, stop ${stop.txHash}`)
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
} finally {
  await cleanup()
}
process.exit(process.exitCode ?? 0)
