// otto/mamoru#613 (spec 018 RCS-30, RCS-46): an account that invests, recovered with the file it was created with, on an anvil fork of Base
// (chain id 8453) with the live operator, its engine on, on the policy a new account starts with.
//   authorized with no money (conservador-live-v8) -> the deposit creates the Safe, with the file as its guardian, and starts it -> the
//   engine invests in the pools and the vaults -> the file asks for a recovery to a new passkey -> it waits, the engine goes on -> the wait is over -> the
//   operator finishes it and tells the app -> the positions are where they were -> the engine invests a later deposit with the permission the
//   first passkey gave -> the new passkey withdraws more than is idle and lent, so the positions pay a part -> the first passkey is
//   refused -> the new passkey stops: every permission revoked, no position left -> it withdraws the rest.
// The contracts are the ones live on Base (the module, the passkey factory, MamoruActionPolicyV3, the vaults, the pools). What the app's
// Worker does with the requests before they reach the operator is in the app's own tests.
//
// The seven days are not waited nor jumped: the end of the wait is written in the module's storage, so the pools and the price feeds
// stay as they are. A clock seven days ahead would stop the engine over prices that nobody updates on a fork.
//
// RPC: E2E_RPC_URL, a public node when unset (e2e-env.ts). Run: bun run e2e:all recovered
import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeFunctionData, erc20Abi, pad, parseAbi, toHex, type Hex, type PublicClient } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address, FundingView, OpView, OwnerSignature, OwnerTxToSign, TransferPlan } from '@mamoru/domain'
import { P256_N } from '@mamoru/account/live'
import { RECOVERY_MODULE, recoveryTypedData, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { recoveryRequestMessage, type RecoveryStateMessage } from '@mamoru/account/guardian/recovery'
import { passkeyOwner } from '@mamoru/account/passkey-owner'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { settingsResponseSignature } from '@mamoru/operator-auth'
import { address, baseRegistry } from '@mamoru/registry'
import { Lab } from '../../../packages/scenarios/fixtures/lab.ts'
import { assertNoKeyInArgv, sanitizedEnv } from '../../../packages/scenarios/fork/anvil.ts'
import { startEnginePort, startForkProxy } from '../../../packages/scenarios/proxy/index.ts'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { bootOperator } from '../src/boot.ts'
import { readSafe } from '../src/chain.ts'
import type { EngineSettingsSource } from '../src/engine-settings.ts'
import { signedCall, warmPrepare } from './e2e-client.ts'
import { e2eBaseEnv } from './e2e-env.ts'
import { catchUpClock, forkUpstreamArgs, fundUsdc, settledForkArgs } from './fork-funding.ts'

e2eBaseEnv({ livePolicy: true })
const DEPOSIT = 20_000_000n
const MORE = 10_000_000n
const SINK = '0x000000000000000000000000000000000000dEaD' as const
const VAULTS = ['vault:gtUSDCp', 'vault:waBasUSDC'] as const
const vaultAbi = parseAbi(['function balanceOf(address) view returns (uint256)', 'function convertToAssets(uint256) view returns (uint256)'])
const sessionsAbi = parseAbi(['function getPermissionIDs(address account) view returns (bytes32[])', 'function isPermissionEnabled(bytes32 permissionId, address account) view returns (bool)'])
const ownersAbi = parseAbi(['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)'])
const t0 = Date.now()
const log = (m: string) => console.log(`[e2e-recovered +${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`)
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
const dir = mkdtempSync(join(tmpdir(), 'mamoru-operator-e2e-recovered-'))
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

// --- the app Worker: the settings the operator pulls, and what it is told of a recovery -------
const secret = randomBytes(32).toString('hex')
const told: RecoveryStateMessage[] = []
const worker = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(req) {
    if (req.method === 'POST') {
      const m = (await req.json()) as RecoveryStateMessage
      told.push(m)
      return Response.json({ state: m.state })
    }
    const on = { base_v8: true, guardian_recovery: true, recovery_alert_banner: true, second_passkey_live: true, approve_any_passkey: true }
    const text = JSON.stringify({ versions: [], strategies: {}, betaAccounts: [], flags: on, scopedFlags: { base_v8: null, guardian_recovery: null, recovery_alert_banner: null, approve_any_passkey: null }, servedAt: new Date().toISOString() })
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
  const [first, next] = [new SoftwarePasskey(PASSKEY_SCALARS.a1), new SoftwarePasskey(PASSKEY_SCALARS.a2)]
  const file = privateKeyToAccount(toHex(0x5a7e0011n, { size: 32 }))
  const newOwner = passkeyOwner(next.x, next.y).address as Address
  const words = (k: SoftwarePasskey) => ({ x: toHex(k.x, { size: 32 }), y: toHex(k.y, { size: 32 }) })
  const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
  const saltNonce = BigInt(Date.now())
  const ctx: AccountContext = {
    accountKey: `e2e-recovered-${saltNonce}`,
    chainId: 8453,
    address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(first.x, first.y), baseRegistry, [], file.address)),
    owners,
    saltNonce: saltNonce.toString(),
    passkey: { credentialId: 'e2e', ...words(first) },
    guardian: file.address,
  }
  const safe = ctx.address as Address
  const fund = (amount: bigint) => fundUsdc(lab, address('USDC', baseRegistry), safe, amount)

  process.env.MAMORU_LIVE = '1'
  process.env.MAMORU_HEAD_LAG = '0'
  // The fork's one node is the chain: nobody else can say that a block of it is final.
  process.env.MAMORU_RECOVERY_WITNESSES = 'none'
  const stateDir = join(dir, 'state')
  const op = await bootOperator({ httpIdleTimeoutSec: 0, blockTimeMs: 1_000, rpcUrl: enginePort.url, secret, stateDir, port: 0, reviewMs: 2_000, waitBlockMs: 1_100, policyId: 'conservador-live-v2', settingsUrl: `http://127.0.0.1:${worker.port}/` })
  stopOperator = op.stop
  await lab.setBalance(op.operator.relayer.address, 10n ** 18n)
  // Ethereum, where this account has nothing.
  op.operator.siblingBackup = { client: { getBlock: async () => ({ number: 7n, hash: `0x${'e1'.repeat(32)}`, timestamp: 1_800_000_000n }), getCode: async () => undefined } as unknown as PublicClient, relayer: () => op.operator.relayer.address, send: async () => Promise.reject(new Error('unused')), busy: async () => false, spendLost: async () => {}, sentFor: () => false, witnesses: () => 'none', forget: () => {}, unsettled: async () => null }
  const settings = op.operator.cfg.settings as EngineSettingsSource
  await settings.pull()
  check(!settings.status().lastError, 'the operator took the settings')

  const as = (k: SoftwarePasskey) => Buffer.from(JSON.stringify(k === first ? ctx : { ...ctx, approver: words(k) })).toString('base64url')
  const call = <T>(k: SoftwarePasskey, method: 'GET' | 'POST', path: string, body?: unknown) => signedCall<T>(op.url, secret, method, `/api/accounts/${ctx.accountKey}/${path}`, as(k), body)
  const ops = async () => (await call<{ ops: OpView[] }>(first, 'GET', 'ops')).json.ops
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
  function browserSign(t: OwnerTxToSign, k: SoftwarePasskey): OwnerSignature {
    const a = k.assert(t.safeTxHash as Hex)
    const s = randomBytes(1)[0]! & 1 ? P256_N - a.s : a.s
    return { prepareId: t.prepareId, authenticatorData: Buffer.from(a.authenticatorData.slice(2), 'hex').toString('base64url'), clientDataJSON: Buffer.from(a.clientDataJSON).toString('base64url'), signature: Buffer.from(der(a.r, s)).toString('base64url') }
  }
  type Act = 'activate' | 'transfer' | 'stop'
  const who = (k: SoftwarePasskey) => (k === first ? 'the first passkey' : 'the new passkey')
  async function approve(k: SoftwarePasskey, kind: Act, body?: unknown): Promise<OpView> {
    const prep = await call<OwnerTxToSign | TransferPlan>(k, 'POST', `${kind}/prepare`, body)
    if (prep.status !== 200) throw new Error(`E2E FAILED: ${kind}/prepare ${prep.status} ${JSON.stringify(prep.json)}`)
    const res = await call<OpView>(k, 'POST', kind, browserSign('ownerTx' in prep.json ? prep.json.ownerTx : prep.json, k))
    if (res.status !== 200) throw new Error(`E2E FAILED: ${kind} ${res.status} ${JSON.stringify(res.json)}`)
    return res.json
  }
  async function confirmed(k: SoftwarePasskey, kind: Act, opId: string): Promise<void> {
    for (const until = Date.now() + 600_000; ; ) {
      const o = (await ops()).find((x) => x.opId === opId)
      if (o?.state === 'confirmed' || o?.state === 'failed') return check(o.state === 'confirmed', `${kind} by ${who(k)} confirmed${o.code ? ` (${o.code})` : ''}`)
      if (Date.now() > until) throw new Error(`E2E FAILED: owner ${kind} still ${o?.state}`)
      await Bun.sleep(1_000)
    }
  }
  const ownerAction = async (k: SoftwarePasskey, kind: Act, body?: unknown) => confirmed(k, kind, (await approve(k, kind, body)).opId)

  // --- what the account holds, read on chain ------------------------------------
  const lent = async () => {
    let sum = 0n
    for (const v of VAULTS) {
      const at = address(v, baseRegistry)
      const shares = await lab.client.readContract({ address: at, abi: vaultAbi, functionName: 'balanceOf', args: [safe] })
      if (shares > 0n) sum += await lab.client.readContract({ address: at, abi: vaultAbi, functionName: 'convertToAssets', args: [shares] })
    }
    return sum
  }
  const held = async () => ({
    positions: (await readSafe(lab.client, safe, baseRegistry)).positions.filter((p) => p.liquidity > 0n).map((p) => ({ pool: p.pool as string, id: String(p.tokenId), liquidity: p.liquidity })),
    usdc: await lab.balanceOf('USDC', safe),
    lent: await lent(),
  })
  type Held = Awaited<ReturnType<typeof held>>
  const show = (h: Held) => `positions [${h.positions.map((p) => `${p.pool} #${p.id} ${p.liquidity}`).join(', ')}], USDC ${h.usdc}, lent ${h.lent}`
  async function until_(what: string, done: (h: Held) => boolean, timeoutMs = 900_000) {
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
  const safeOwners = async () => (await lab.client.readContract({ address: safe, abi: ownersAbi, functionName: 'getOwners' })).map((o) => o.toLowerCase())
  const guardians = () => lab.client.readContract({ address: RECOVERY_MODULE, abi: socialRecoveryModuleAbi, functionName: 'getGuardians', args: [safe] })
  const onlyTheFile = async () => (await guardians()).join().toLowerCase() === file.address.toLowerCase()
  /** The permissions the engine holds on the Safe, as the chain has them. */
  const sessions = address('SmartSession', baseRegistry)
  const permissions = () => lab.client.readContract({ address: sessions, abi: sessionsAbi, functionName: 'getPermissionIDs', args: [safe] })
  const enabled = async (ids: readonly Hex[]) => (await Promise.all(ids.map((id) => lab.client.readContract({ address: sessions, abi: sessionsAbi, functionName: 'isPermissionEnabled', args: [id, safe] })))).filter(Boolean).length
  /** At least `n` more reviews, none of them failed: the engine is alive. */
  async function reviews(n: number): Promise<void> {
    const seen = () => op.operator.engineHealthSnapshot()[0]!
    const from = seen().reviewsLastHour
    for (const until = Date.now() + 300_000; seen().reviewsLastHour < from + n; ) {
      if (Date.now() > until) throw new Error(`E2E FAILED: the engine stopped reviewing: ${JSON.stringify(seen())}`)
      await Bun.sleep(1_000)
    }
  }

  // --- the account of a new user: authorized with no money, created with its file by the first deposit -----
  await warmPrepare(op.operator, () => op.operator.prepareActivate(ctx))
  const armed = await approve(first, 'activate')
  check(armed.code === 'ARMED' && !(await lab.client.getCode({ address: safe })), 'authorized with no money in it: armed, and no Safe yet')
  await fund(DEPOSIT)
  await confirmed(first, 'activate', armed.opId)
  check((await call<FundingView>(first, 'GET', 'funding')).json.active, 'the account is active')
  check(op.operator.authorizationsSnapshot()[0]!.policyId === 'conservador-live-v8', 'on conservador-live-v8')
  check(await onlyTheFile(), 'its file is its one guardian since the Safe was created')
  const granted = await permissions()
  check(granted.length > 0 && (await enabled(granted)) === granted.length, `${granted.length} permission(s) for the engine, all in force`)
  const invested = await until_('the engine invested in both pools and the vaults', (h) => h.positions.length >= 2 && h.lent > DEPOSIT / 4n)

  // --- the recovery, asked for with the file ------------------------------------------------------
  const nonce = 'e2e-nonce-613-recovered-x'
  const issuedAt = new Date().toISOString()
  const message = recoveryRequestMessage({ domain: 'app.mamoru.lol', account: safe, guardian: file.address, newOwner, chainIds: [8453], waitSeconds: 7 * 86_400, nonce, issuedAt })
  const asked = await call<{ prepareId: string; recoveryNonce: string }>(first, 'POST', 'guardian-recovery/prepare', { guardian: file.address, newPasskey: words(next), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: 'app.mamoru.lol' })
  check(asked.status === 200, `the operator prepared the request of the file (${asked.status} ${JSON.stringify(asked.status === 200 ? 'ok' : asked.json)})`)
  const signature = await file.signTypedData(recoveryTypedData({ chainId: 8453, safe, newOwners: [newOwner], nonce: BigInt(asked.json.recoveryNonce), module: RECOVERY_MODULE, registry: baseRegistry }))
  const sent = await call<{ state?: string }>(first, 'POST', 'guardian-recovery', { prepareId: asked.json.prepareId, signature })
  check(sent.status === 200 && sent.json.state === 'requested', `the request is on chain (${sent.status})`)
  const recovery = () => op.operator.account(ctx).acc.guardianRecovery
  await op.operator.tickGuardianRecoveries()
  check(recovery()?.state === 'waiting', 'it waits')
  await reviews(3)
  check((await held()).positions.length === invested.positions.length, 'the engine goes on, with its positions, while it waits')
  // What the first passkey approves and does not send in time.
  const late = await call<TransferPlan>(first, 'POST', 'transfer/prepare', { to: SINK, amountUsdc: '1000000' })
  check(late.status === 200, 'the first passkey can still prepare a withdrawal')

  // --- the end of the wait, written where the module keeps it --------------------------------------
  const waits = await lab.client.readContract({ address: RECOVERY_MODULE, abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] })
  const { accessList } = await lab.rpc<{ accessList: { address: string; storageKeys: Hex[] }[] }>('eth_createAccessList', [{ to: RECOVERY_MODULE, data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'getRecoveryRequest', args: [safe] }) }, 'latest'])
  let slot: Hex | null = null
  for (const k of accessList.find((x) => x.address.toLowerCase() === RECOVERY_MODULE.toLowerCase())?.storageKeys ?? []) if (BigInt((await lab.client.getStorageAt({ address: RECOVERY_MODULE, slot: k })) ?? 0) === waits.executeAfter) slot = k
  if (!slot) throw new Error('E2E FAILED: the end of the wait is in no slot of the module')
  const over = (await lab.client.getBlock()).timestamp - 1n
  await lab.rpc('anvil_setStorageAt', [RECOVERY_MODULE, slot, pad(toHex(over), { size: 32 })])

  for (const until = Date.now() + 300_000; recovery()?.state !== 'bound'; await Bun.sleep(1_000)) {
    await op.operator.tickGuardianRecoveries()
    if (Date.now() > until) throw new Error(`E2E FAILED: the recovery is ${JSON.stringify(recovery())}`)
  }
  check((await safeOwners()).join() === newOwner.toLowerCase(), 'the new passkey is the one owner')
  check((await lab.client.readContract({ address: safe, abi: ownersAbi, functionName: 'getThreshold' })) === 1n, 'and signs alone')
  check(told.length === 1 && told[0]!.state === 'bound' && told[0]!.newOwner.toLowerCase() === newOwner.toLowerCase(), 'the app was told, once')
  check(await onlyTheFile(), 'the file is still its one guardian')
  check((await permissions()).join() === granted.join() && (await enabled(granted)) === granted.length, 'and the permissions are the ones the first passkey gave')

  // --- the money, right after --------------------------------------------------------------------------
  const after = await held()
  log(show(after))
  check(invested.positions.every((p) => after.positions.some((q) => q.id === p.id && q.liquidity === p.liquidity)), 'every position is where it was')
  await reviews(3)
  const before = await ops()
  await fund(MORE)
  await until_('the engine invests a later deposit, with the permission the first passkey gave', (h) => h.usdc < MORE / 2n && h.lent > after.lent)
  check((await ops()).slice(before.length).some((o) => o.opId.startsWith('eng-') && o.state === 'confirmed'), 'by operations of its own')
  const sink = await lab.balanceOf('USDC', SINK)
  const transfers = async () => (await ops()).filter((o) => o.kind === 'transfer').length
  const old = await call<{ code?: string }>(first, 'POST', 'transfer', browserSign(late.json.ownerTx, first))
  check(old.status === 404 && old.json.code === 'PREPARE_UNKNOWN', `what the first passkey had prepared is not taken (${old.status} ${old.json.code})`)
  const refused = await call<{ code?: string }>(first, 'POST', 'transfer/prepare', { to: SINK, amountUsdc: '1000000' })
  check(refused.status === 409 && refused.json.code === 'SIGNER_NOT_OWNER', `nor does it prepare another (${refused.status} ${refused.json.code})`)
  await reviews(3)
  check((await transfers()) === 0 && (await lab.balanceOf('USDC', SINK)) === sink, 'and no withdrawal comes of either')

  // --- the new passkey's first approval: more than is idle and lent, so the positions pay a part ---------
  const now = await held()
  const total = now.usdc + now.lent
  const out = total + 3_000_000n
  await ownerAction(next, 'transfer', { to: SINK, amountUsdc: out.toString() })
  check((await lab.balanceOf('USDC', SINK)) - sink === out, `a withdrawal of ${out}, ${total} of it idle or lent, arrives whole`)
  const left = await held()
  log(show(left))
  check(now.positions.some((p) => (left.positions.find((q) => q.id === p.id)?.liquidity ?? 0n) < p.liquidity), 'a part of it out of the positions')
  await reviews(3)

  // --- and it stops --------------------------------------------------------------------------------------
  // With any it was given since the start.
  const inForce = await permissions()
  await ownerAction(next, 'stop')
  const stopped = await held()
  log(show(stopped))
  check(!(await call<FundingView>(next, 'GET', 'funding')).json.active, 'the account is stopped')
  check(stopped.positions.length === 0 && stopped.lent === 0n, 'no position and nothing lent is left')
  check((await permissions()).length === 0 && (await enabled([...new Set([...granted, ...inForce])])) === 0, 'and every permission the engine had is revoked')
  const rest = await lab.client.readContract({ address: address('USDC', baseRegistry), abi: erc20Abi, functionName: 'balanceOf', args: [safe] })
  check(rest > 1_000_000n, `${rest} USDC in the Safe`)
  await ownerAction(next, 'transfer', { to: SINK, amountUsdc: rest.toString() })
  check((await lab.balanceOf('USDC', safe)) === 0n, 'the new passkey withdraws the rest')
  check(enginePort.stats().rejectedLabMethods === 0, 'operator used no anvil_/evm_ methods')
  log('RESULT PASS')
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
} finally {
  await cleanup()
}
process.exit(process.exitCode ?? 0)
