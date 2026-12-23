// otto/mamoru#613 (spec 018 T1, RC-01, RC-03 to RC-06, RC-26): any passkey the Safe has as an owner approves, and no other. The operator
// over a fake chain (owner-world.ts); the same paths on real contracts are in approving-signer-fork.test.ts.
import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { decodeFunctionData, keccak256, numberToHex, toHex, type Hex } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { browserOwnerSignature } from '@mamoru/account/live'
import { decodeContractSignature, passkeyOwner, SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, SIGNER_PROXY_CREATION_CODE, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import { allFlagsOff } from '@mamoru/policy'
import { factorySpec } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import type { Operator, OperatorConfig } from '../src/operator.ts'
import type { AccountState } from '../src/state.ts'
import { ctx, odd as K2, passkey as K1, quiet, SAFE, sign, TO, world } from './owner-world.ts'

const SHARED = address('SafeWebAuthnSharedSigner', baseRegistry) as Address
const P2 = passkeyOwner(K2.x, K2.y).address
/** The proxy of the creation passkey: what it is once a recovery took its shared signer away and it was added again. */
const P1 = passkeyOwner(K1.x, K1.y).address
/** Nobody's: a key this account never had. */
const K4 = new SoftwarePasskey(numberToHex(0x5a7e0004n, { size: 32 }))
const named = (k: { x: bigint; y: bigint }): AccountContext => ({ ...ctx, approver: { x: toHex(k.x, { size: 32 }), y: toHex(k.y, { size: 32 }) } })
const byK2 = named(K2)

const flag = (accounts: string[] | null | undefined, second = false): Partial<OperatorConfig> => ({
  opsFlags: () => ({ ...allFlagsOff(), approve_any_passkey: accounts === null, second_passkey_live: second }),
  opsScopedFlags: () => (accounts === undefined ? {} : { approve_any_passkey: accounts }),
})
const ON = flag(['k'])

/** The factory's runtime code, cut from its creation code with its one immutable (the singleton) in place. */
function factoryCode(): Hex {
  const proxy = SIGNER_PROXY_CREATION_CODE.slice(2).toLowerCase()
  const init = factorySpec().input.slice(2 + 64).toLowerCase().replaceAll(proxy, 'P')
  const full = init.replaceAll(`7f${'0'.repeat(64)}`, `7f${'0'.repeat(24)}${SIGNER_SINGLETON.slice(2).toLowerCase()}`).replaceAll('P', proxy)
  const code = `0x${full.slice(270, full.length - 4556)}` as Hex
  if (keccak256(code) !== SIGNER_FACTORY_CODEHASH) throw new Error('not the factory runtime code')
  return code
}

/** A deployed Safe with 5 USDC owned by `owners`, whose proxies have code. */
function safeOf(owners: Address[], cfg = ON) {
  const w = world(5_000_000n, cfg)
  w.chain.deployed = true
  w.knobs.owners = owners
  return w
}
const transfer = async (op: Operator, c: AccountContext) => (await op.prepareTransfer(c, { to: TO, amountUsdc: '1000000' })).ownerTx
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { status?: number; code?: string }) => ({ status: e.status, code: e.code }))
const signatureOf = (data: Hex) => decodeFunctionData({ abi: safeAbi, data }).args![9] as Hex
const signerOfExec = (data: Hex) => decodeContractSignature(signatureOf(data)).signer
type Privates = { fireArmed(a: AccountState, usdc: bigint): Promise<void> }
const fire = (op: Operator, a: AccountState, usdc: bigint) => quiet(() => (op as unknown as Privates).fireArmed(a, usdc))

describe('the flag approve_any_passkey', () => {
  test('off, or on for another account: the named key is ignored and only the creation passkey approves, with the same bytes', async () => {
    for (const cfg of [flag(undefined), flag([]), flag(['someone-else'])]) {
      const w = safeOf([P2, SHARED], cfg)
      const t = await transfer(w.op, byK2)
      w.knobs.sim = 'revert'
      expect(await quiet(() => refusal(w.op.submit(byK2, 'transfer', sign(t, K2)))).then((r) => r.out)).toEqual({ status: 400, code: 'BAD_SIGNATURE' })
      expect(w.sent).toHaveLength(0)
      w.knobs.sim = 'ok'
      const again = await transfer(w.op, byK2)
      const sig = sign(again, K1)
      expect((await quiet(() => w.op.submit(byK2, 'transfer', sig))).out).toMatchObject({ state: 'confirmed' })
      expect(w.sent).toHaveLength(1)
      expect(signatureOf(w.sent[0]!.data!)).toBe(browserOwnerSignature(sig, again.safeTxHash as Hex).toLowerCase() as Hex)
    }
  })

  test('RCS-08: on, and a client that names no key: the creation passkey approves as before, with the same bytes', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, ctx)
    const sig = sign(t, K1)
    expect((await quiet(() => w.op.submit(ctx, 'transfer', sig))).out).toMatchObject({ state: 'confirmed' })
    expect(signatureOf(w.sent[0]!.data!)).toBe(browserOwnerSignature(sig, t.safeTxHash as Hex).toLowerCase() as Hex)
  })
})

describe('a passkey the Safe has as an owner approves', () => {
  test('RCS-01: its proxy has code: one transaction, signed as its proxy; the stored account keeps no approving key', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, byK2)
    expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'confirmed' })
    expect(w.sent.map((x) => x.to)).toEqual([SAFE])
    expect(signerOfExec(w.sent[0]!.data!)).toBe(P2)
    expect(w.state.accounts.k!.ctx).toEqual(ctx)
  })

  test('RCS-02: its proxy has no code: created first, then the withdrawal; both are counted', async () => {
    const w = safeOf([P2, SHARED])
    w.knobs.code.set(P2.toLowerCase(), '0x')
    w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode())
    const t = await transfer(w.op, byK2)
    expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'confirmed' })
    expect(w.sent.map((x) => x.to)).toEqual([SIGNER_FACTORY, SAFE])
    expect(w.state.accounts.k!.sponsored![0]!.wei).toBe(((200_000n + 150_000n) * w.knobs.gasPrice).toString())
    // The next one finds it there.
    const next = await transfer(w.op, byK2)
    await quiet(() => w.op.submit(byK2, 'transfer', sign(next, K2)))
    expect(w.sent.map((x) => x.to)).toEqual([SIGNER_FACTORY, SAFE, SAFE])
  })

  test('RCS-02: a createSigner that reverts ends it: the withdrawal is never sent', async () => {
    const w = safeOf([P2, SHARED])
    w.knobs.code.set(P2.toLowerCase(), '0x')
    w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode())
    w.knobs.createOk = false
    const t = await transfer(w.op, byK2)
    expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'failed', code: 'SIGNER_CREATE_FAILED' })
    expect(w.sent.map((x) => x.to)).toEqual([SIGNER_FACTORY])
  })

  test('RC-04: a simulation that reverts with the proxy still to be created sends nothing at all', async () => {
    const w = safeOf([P2, SHARED])
    w.knobs.code.set(P2.toLowerCase(), '0x')
    w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode())
    const t = await transfer(w.op, byK2)
    w.knobs.sim = 'revert'
    expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'failed', code: 'OWNER_TX_REVERTS' })
    expect(w.sent).toHaveLength(0)
  })

  test('RCS-04: start and stop by each passkey', async () => {
    for (const [c, k, signer] of [[ctx, K1, SHARED], [byK2, K2, P2]] as const) {
      const w = safeOf([P2, SHARED])
      await quiet(async () => w.op.submit(c, 'activate', sign(await w.op.prepareActivate(c), k)))
      expect(w.state.accounts.k!.active).toBe(true)
      expect(signerOfExec(w.sent.at(-1)!.data!)).toBe(signer)
      await quiet(async () => w.op.submit(c, 'stop', sign(await w.op.prepareStop(c), k)))
      expect(w.state.accounts.k!.active).toBe(false)
      expect(signerOfExec(w.sent.at(-1)!.data!)).toBe(signer)
    }
  })

  test('RCS-11: after a recovery the address is still the one the creation passkey derives; the new passkey approves, the creation one does not', async () => {
    const w = safeOf([P2])
    expect(w.op.account(byK2, { readOnly: true }).live.safe).toBe(SAFE)
    const t = await transfer(w.op, byK2)
    // Refused before any prompt, and at the submit of what the other passkey prepared.
    expect(await refusal(transfer(w.op, ctx))).toEqual({ status: 409, code: 'SIGNER_NOT_OWNER' })
    expect(await refusal(w.op.submit(ctx, 'transfer', sign(t, K1)))).toEqual({ status: 409, code: 'SIGNER_NOT_OWNER' })
    expect(w.sent).toHaveLength(0)
    expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'confirmed' })
  })
})

describe('RCS-16: the creation passkey, replaced by a recovery and added again, is its own proxy', () => {
  test('it withdraws, signed as that proxy, whether the client names its key or no key', async () => {
    for (const c of [ctx, named(K1)]) {
      const w = safeOf([P1, P2])
      const t = await transfer(w.op, c)
      expect((await quiet(() => w.op.submit(c, 'transfer', sign(t, K1)))).out).toMatchObject({ state: 'confirmed' })
      expect(w.sent.map((x) => x.to)).toEqual([SAFE])
      expect(signerOfExec(w.sent[0]!.data!)).toBe(P1)
      expect(w.op.account(c, { readOnly: true }).live.safe).toBe(SAFE)
    }
  })

  test('the Safe has both: the shared signer, as always', async () => {
    const w = safeOf([P1, SHARED])
    const t = await transfer(w.op, ctx)
    await quiet(() => w.op.submit(ctx, 'transfer', sign(t, K1)))
    expect(signerOfExec(w.sent[0]!.data!)).toBe(SHARED)
  })

  test('the flag off: it signs as the shared signer only, which is today, and the Safe refuses it', async () => {
    const w = safeOf([P1, P2], flag([]))
    const t = await transfer(w.op, ctx)
    w.knobs.sim = 'revert'
    expect((await quiet(() => w.op.submit(ctx, 'transfer', sign(t, K1)))).out).toMatchObject({ state: 'failed', code: 'OWNER_TX_REVERTS' })
    expect(w.sent).toHaveLength(0)
  })
})

describe('RC-26, RC-50: the cancel of a recovery is behind second_passkey_live alone, everything else behind approve_any_passkey alone', () => {
  const bad = { ...ctx, approver: { x: '0x' as Hex, y: numberToHex(1n) } }
  /** The key each of these hands to the guardian relay: undefined is the creation passkey, exactly as before. */
  async function handed(cfg: Partial<OperatorConfig>, c: AccountContext) {
    const w = safeOf([P2, SHARED], cfg)
    const seen: Record<string, unknown> = {}
    const note = (what: string) => async (a: { approver?: unknown }) => ((seen[what] = a.approver), { status: {} })
    ;(w.op as unknown as { guardianRelayHeld: unknown }).guardianRelayHeld = { prepareCancel: note('cancel/prepare'), submit: note('cancel'), prepareRemove: note('remove/prepare') }
    await quiet(async () => {
      await w.op.prepareCancelRecovery(c)
      await w.op.submitCancelRecovery(c, {} as never)
      await w.op.prepareGuardianRemove(c, {})
    })
    return { cancel: [seen['cancel/prepare'], seen.cancel], remove: seen['remove/prepare'] }
  }
  const k1 = { x: K1.x, y: K1.y }
  const k2 = { x: K2.x, y: K2.y }

  test('both off: the named key goes nowhere', async () => {
    for (const cfg of [{}, flag(undefined), flag([])]) expect(await handed(cfg, byK2)).toEqual({ cancel: [undefined, undefined], remove: undefined })
  })

  test('approve_any_passkey alone: not the cancel', async () => {
    expect(await handed(ON, byK2)).toEqual({ cancel: [undefined, undefined], remove: k2 })
  })

  test('second_passkey_live alone: the cancel and nothing else', async () => {
    expect(await handed(flag(undefined, true), byK2)).toEqual({ cancel: [k2, k2], remove: undefined })
    expect(await handed(flag(undefined, true), ctx)).toEqual({ cancel: [k1, k1], remove: undefined })
    const w = safeOf([P2, SHARED], flag(undefined, true))
    expect(await refusal(w.op.prepareCancelRecovery(bad))).toEqual({ status: 400, code: 'BAD_REQUEST' })
    w.knobs.sim = 'ok'
    const t = await transfer(w.op, byK2)
    w.knobs.sim = 'revert'
    expect((await quiet(() => refusal(w.op.submit(byK2, 'transfer', sign(t, K2))))).out).toEqual({ status: 400, code: 'BAD_SIGNATURE' })
  })

  test('both on', async () => {
    expect(await handed(flag(null, true), byK2)).toEqual({ cancel: [k2, k2], remove: k2 })
  })
})

describe('RC-03: the creation key is the operator\'s own', () => {
  test('a context that presents another key as the creation one is not that account', async () => {
    const w = safeOf([P2, SHARED])
    const claimed: AccountContext = { ...ctx, passkey: { ...ctx.passkey, ...named(K2).approver! } }
    expect((await quiet(() => refusal(Promise.resolve().then(() => w.op.account(claimed))))).out).toEqual({ status: 400, code: 'ACCOUNT_MISMATCH' })
    expect(w.op.approverOf(byK2)).toMatchObject({ creation: { x: K1.x, y: K1.y }, key: { x: K2.x, y: K2.y } })
    expect(w.op.approverOf(ctx)).toMatchObject({ creation: { x: K1.x, y: K1.y }, key: { x: K1.x, y: K1.y } })
  })
})

describe('anything else is refused and the relayer spends nothing', () => {
  test('RCS-03: no factory on this network, or other code at its address: refused at the prepare, before any prompt', async () => {
    for (const code of ['0x', '0x01'] as Hex[]) {
      const w = safeOf([P2, SHARED])
      w.knobs.code.set(P2.toLowerCase(), '0x')
      w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), code)
      expect(await refusal(transfer(w.op, byK2))).toEqual({ status: 409, code: 'SIGNER_FACTORY_MISSING' })
      // The creation passkey needs no factory.
      expect((await transfer(w.op, ctx)).prepareId).toBeTruthy()
    }
  })

  test('RC-05: the factory\'s code is asked for on its own: gone after the prepare, nothing is sent, though a call to it would succeed', async () => {
    const w = safeOf([P2, SHARED])
    w.knobs.code.set(P2.toLowerCase(), '0x')
    w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode())
    const t = await transfer(w.op, byK2)
    w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), '0x')
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K2)))).toEqual({ status: 409, code: 'SIGNER_FACTORY_MISSING' })
    expect(w.sent).toHaveLength(0)
  })

  test('RCS-05: a passkey removed on chain is refused from the chain, at the prepare and at the submit', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, byK2)
    w.knobs.owners = [SHARED]
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K2)))).toEqual({ status: 409, code: 'SIGNER_NOT_OWNER' })
    expect(await refusal(transfer(w.op, byK2))).toEqual({ status: 409, code: 'SIGNER_NOT_OWNER' })
    expect(w.sent).toHaveLength(0)
  })

  test('RCS-06: a key nobody has as an owner, with a valid assertion of it', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, ctx)
    expect(await refusal(w.op.submit(named(K4), 'transfer', sign(t, K4)))).toEqual({ status: 409, code: 'SIGNER_NOT_OWNER' })
    expect(w.sent).toHaveLength(0)
  })

  test('RC-04: one passkey\'s assertion under the other\'s name, whatever the simulation would say', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, byK2)
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K1)))).toEqual({ status: 400, code: 'BAD_SIGNATURE' })
    expect(w.sent).toHaveLength(0)
  })

  test('RC-03: owners that cannot be read refuse another passkey, retryable, and never stop the creation one', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, byK2)
    const own = await transfer(w.op, ctx)
    w.knobs.owners = 'down'
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K2)))).toEqual({ status: 503, code: 'OWNER_CHECK_UNAVAILABLE' })
    expect(w.sent).toHaveLength(0)
    expect((await quiet(() => w.op.submit(ctx, 'transfer', sign(own, K1)))).out).toMatchObject({ state: 'confirmed' })
  })

  test('a named key that is not one', async () => {
    const w = safeOf([P2, SHARED])
    expect(await refusal(Promise.resolve().then(() => w.op.account({ ...ctx, approver: { x: '0x' as Hex, y: numberToHex(1n) } })))).toEqual({ status: 400, code: 'BAD_REQUEST' })
  })
})

describe('RCS-09: an activation that waits armed is checked against the passkey that approved it', () => {
  /** Approved by K2 before any deposit, then the operator starts again and the deposit lands. */
  async function armed(restartWith: Partial<OperatorConfig> = {}) {
    const w = safeOf([P2, SHARED])
    w.chain.usdc = 0n
    const t = await w.op.prepareActivate(byK2)
    expect((await quiet(() => w.op.submit(byK2, 'activate', sign(t, K2)))).out).toMatchObject({ code: 'ARMED' })
    expect(w.state.accounts.k!.armed!.signer).toEqual({ ...byK2.approver!, kind: 'proxy' })
    const next = w.restart(restartWith)
    w.chain.usdc = 5_000_000n
    return { w, ...next, acc: next.state.accounts.k! }
  }

  test('it runs after a restart', async () => {
    const a = await armed()
    expect(a.acc.armed!.signer).toEqual({ ...byK2.approver!, kind: 'proxy' })
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.active).toBe(true)
    expect(signerOfExec(a.w.sent.at(-1)!.data!)).toBe(P2)
  })

  test('that passkey removed from the Safe meanwhile: dropped, nothing sent', async () => {
    const a = await armed()
    a.w.knobs.owners = [SHARED]
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.armed).toBeUndefined()
    expect(a.acc.ops.at(-1)).toMatchObject({ state: 'failed', code: 'SIGNER_NOT_OWNER' })
    expect(a.w.sent).toHaveLength(0)
  })

  test('the flag turned off meanwhile: kept, not sent', async () => {
    const a = await armed(flag([]))
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.armed).toBeDefined()
    expect(a.w.sent).toHaveLength(0)
  })

  /** The same, approved by the creation passkey. */
  async function armedByK1(owners: Address[], cfg: Partial<OperatorConfig>, restartWith = cfg) {
    const w = safeOf(owners, cfg)
    w.chain.usdc = 0n
    await quiet(async () => w.op.submit(ctx, 'activate', sign(await w.op.prepareActivate(ctx), K1)))
    const kept = w.state.accounts.k!.armed!.signer
    const next = w.restart(restartWith)
    w.chain.usdc = 5_000_000n
    return { w, kept, ...next, acc: next.state.accounts.k! }
  }

  test('one the creation passkey gave runs as before, the flag on, off, or changed in between', async () => {
    for (const [cfg, later] of [[ON, ON], [flag([]), flag([])], [ON, flag([])], [flag([]), ON]] as const) {
      const a = await armedByK1([P2, SHARED], cfg, later)
      // With the flag off the state file is what it was before this change.
      expect(a.kept).toEqual(cfg === ON ? { ...named(K1).approver!, kind: 'shared' } : undefined)
      await fire(a.op, a.acc, 5_000_000n)
      expect(a.acc.active).toBe(true)
      expect(signerOfExec(a.w.sent.at(-1)!.data!)).toBe(SHARED)
    }
  })

  test('the creation passkey, by then only its own proxy on the Safe: what it signed as the shared signer is dropped, nothing sent', async () => {
    const a = await armedByK1([P2, SHARED], ON)
    a.w.knobs.owners = [P1, P2]
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.armed).toBeUndefined()
    expect(a.acc.ops.at(-1)).toMatchObject({ state: 'failed', code: 'SIGNER_NOT_OWNER' })
    expect(a.w.sent).toHaveLength(0)
  })

  test('and one it gave as its proxy runs as that proxy', async () => {
    const a = await armedByK1([P1, P2], ON)
    expect(a.kept).toEqual({ ...named(K1).approver!, kind: 'proxy' })
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.active).toBe(true)
    expect(signerOfExec(a.w.sent.at(-1)!.data!)).toBe(P1)
  })
})

test('RC-06: no operator source builds or checks an owner signature for the creation passkey alone', () => {
  const src = join(import.meta.dir, '../src')
  const direct = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts'))
    .filter((f) => /\b(browserOwnerSignature|verifyOwnerSignature|browserPasskeyOwnerSignature|verifyPasskeyOwnerSignature)\b/.test(readFileSync(join(src, f), 'utf8')))
  expect(direct).toEqual([])
})
