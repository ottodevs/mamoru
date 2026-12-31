// otto/mamoru#613 (spec 018 T1, RC-01, RC-03 to RC-06, RC-26): any passkey the Safe has as an owner approves, and no other. The operator
// over a fake chain (owner-world.ts); the same paths on real contracts are in approving-signer-fork.test.ts.
import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, keccak256, numberToHex, toHex, type Hex } from 'viem'
import type { AccountContext, Address } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { browserOwnerSignature } from '@mamoru/account/live'
import { approvingSigner, decodeContractSignature, passkeyOwner, SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, SIGNER_PROXY_CREATION_CODE, SIGNER_SINGLETON } from '@mamoru/account/passkey-owner'
import { allFlagsOff } from '@mamoru/policy'
import { factorySpec } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import type { ApproverCheck } from '../src/approver.ts'
import { EXECUTION_SUCCESS_TOPIC } from '../src/backup-owner.ts'
import { checkPayload } from '../src/engine-settings.ts'
import type { Operator, OperatorConfig } from '../src/operator.ts'
import { operatorSignature, startServer } from '../src/server.ts'
import { DEFAULT_SPONSOR } from '../src/sponsorship.ts'
import type { AccountState, StoredOp } from '../src/state.ts'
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

  test('its proxy was there when the gas was reserved, and the next read is from a node behind: waited for, never created unreserved, never dropped at once', async () => {
    for (const [behind, state, sent] of [[4, 'confirmed', [SAFE]], [1_000, 'failed', []]] as const) {
      const w = safeOf([P2, SHARED])
      w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode())
      const t = await transfer(w.op, byK2)
      const op = w.op as unknown as { preflight(...a: unknown[]): Promise<unknown> }
      const preflight = op.preflight.bind(op)
      op.preflight = async (...a) => {
        const r = await preflight(...a)
        w.knobs.lag.set(P2.toLowerCase(), behind)
        return r
      }
      const r = (await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out as { state: string }
      expect([behind, r.state, w.sent.map((x) => x.to)]).toEqual([behind, state, [...sent]])
    }
  })

  test('RC-05: a transaction its Safe pays gives the proxy\'s gas back too, or is not sent: prepared for another passkey, it never had it in its fee', async () => {
    const cfg = { ...ON, sponsor: { ...DEFAULT_SPONSOR, perAccount: 0 } }
    const make = async (c: AccountContext) => {
      const w = safeOf([P2, SHARED], cfg)
      w.chain.safeEth = 10n ** 16n
      w.knobs.code.set(P2.toLowerCase(), '0x')
      w.knobs.code.set(SIGNER_FACTORY.toLowerCase(), factoryCode())
      const t = await transfer(w.op, c)
      expect(t.summary.at(-1)).toContain("Your Safe pays this transaction's network fee")
      return { w, t }
    }
    const baseGas = (data: Hex) => decodeFunctionData({ abi: safeAbi, data }).args![5]
    const own = await make(byK2)
    expect((await quiet(() => own.w.op.submit(byK2, 'transfer', sign(own.t, K2)))).out).toMatchObject({ state: 'confirmed' })
    expect(own.w.sent.map((x) => x.to)).toEqual([SIGNER_FACTORY, SAFE])
    expect(baseGas(own.w.sent[1]!.data!)).toBe(120_000n + 250_000n)
    const other = await make(ctx)
    expect((await quiet(() => other.w.op.submit(byK2, 'transfer', sign(other.t, K2)))).out).toMatchObject({ state: 'failed', code: 'SIGNER_NOT_IN_FEE' })
    expect(other.w.sent).toHaveLength(0)
    // A Safe not deployed yet, one of its first owners this passkey's proxy: the deploy in that fee does not stand for the proxy.
    const w = world(5_000_000n, cfg)
    w.chain.safeEth = 10n ** 16n
    const t = await transfer(w.op, ctx)
    const signer = approvingSigner(K1, K2, [P2], baseRegistry)
    ;(w.op as unknown as { approverCheck(): Promise<ApproverCheck> }).approverCheck = async () => ({ refusal: null, signer, create: signer })
    expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'failed', code: 'SIGNER_NOT_IN_FEE' })
    expect(w.sent).toHaveLength(0)
    // Its proxy there already, nothing is missing from that fee; nor for the passkey it was prepared for.
    for (const [c, k] of [[byK2, K2], [ctx, K1]] as const) {
      const w = (await make(ctx)).w
      if (c === byK2) w.knobs.code.delete(P2.toLowerCase())
      const t = await transfer(w.op, ctx)
      expect((await quiet(() => w.op.submit(c, 'transfer', sign(t, k)))).out).toMatchObject({ state: 'confirmed' })
      expect(baseGas(w.sent.at(-1)!.data!)).toBe(120_000n)
    }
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

  test('RC-03: owners that cannot be read refuse every passkey, the creation one too, and it can be tried again', async () => {
    const w = safeOf([P2, SHARED])
    const UNREAD = { status: 503, code: 'OWNER_CHECK_UNAVAILABLE' }
    const t = await transfer(w.op, byK2)
    const own = await transfer(w.op, ctx)
    w.knobs.owners = 'down'
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K2)))).toEqual(UNREAD)
    expect(await refusal(w.op.submit(ctx, 'transfer', sign(own, K1)))).toEqual(UNREAD)
    expect(await refusal(transfer(w.op, ctx))).toEqual(UNREAD)
    expect(w.sent).toHaveLength(0)
    // The same approval goes through once they can be read.
    w.knobs.owners = [P2, SHARED]
    expect((await quiet(() => w.op.submit(ctx, 'transfer', sign(own, K1)))).out).toMatchObject({ state: 'confirmed' })
  })

  test('RC-03: a read of the owners that fails once or twice, once the approval is on its way, does not spend it', async () => {
    for (const [fails, sent] of [[1, 1], [2, 1], [3, 0]] as const) {
      const w = safeOf([P2, SHARED])
      const t = await transfer(w.op, byK2)
      let left = 0
      // Read by the submit; every read after its answer is the one of an approval about to be sent.
      const real = w.op as unknown as { approverForSend(...a: unknown[]): Promise<unknown> }
      const forSend = real.approverForSend.bind(w.op)
      real.approverForSend = (...a) => ((left = fails), forSend(...a))
      Object.defineProperty(w.knobs, 'owners', { get: () => (left > 0 ? (left--, 'down') : [P2, SHARED]) })
      const { out } = await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))
      expect(out).toMatchObject(sent ? { state: 'confirmed' } : { state: 'failed', code: 'OWNER_CHECK_UNAVAILABLE' })
      expect(w.sent).toHaveLength(sent)
    }
  })

  test('the flag off: nobody asks for the owners, so not reading them stops nothing', async () => {
    const w = safeOf([P2, SHARED], flag([]))
    w.knobs.owners = 'down'
    const t = await transfer(w.op, ctx)
    expect((await quiet(() => w.op.submit(ctx, 'transfer', sign(t, K1)))).out).toMatchObject({ state: 'confirmed' })
    expect(w.knobs.asked).not.toContain('getOwners')
  })

  test('a signature that is not the second passkey\'s spends the approval, like one the chain refuses', async () => {
    const w = safeOf([P2, SHARED])
    const t = await transfer(w.op, byK2)
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K1)))).toEqual({ status: 400, code: 'BAD_SIGNATURE' })
    expect(await refusal(w.op.submit(byK2, 'transfer', sign(t, K2)))).toMatchObject({ status: 404 })
    expect(w.sent).toHaveLength(0)
  })

  test('a named key that is not one, through the signed header of the Worker: 400 on every route, and nothing of it is kept', async () => {
    const w = safeOf([P2, SHARED], flag(['k'], true))
    const secret = 'test-operator-secret'
    const server = startServer(w.op, { secret, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({}) } as never, gitSha: 'abc', bootedAt: Date.now(), admission: { preparesPerMinute: 1_000, preparesPerMinuteAll: 1_000 } })
    const post = async (c: unknown, route: string, body: unknown) => {
      const header = Buffer.from(JSON.stringify(c)).toString('base64url')
      const path = `/api/accounts/k/${route}`
      const text = JSON.stringify(body)
      const ts = Math.floor(Date.now() / 1000).toString()
      const r = await fetch(`http://127.0.0.1:${server.port}${path}`, { method: 'POST', body: text, headers: { 'x-mamoru-account': header, 'x-mamoru-ts': ts, 'x-mamoru-sig': operatorSignature(secret, 'POST', path, header, text, ts) } })
      return { status: r.status, code: ((await r.json()) as { code?: string }).code }
    }
    const k2 = byK2.approver!
    try {
      const out = await quiet(async () => {
        for (const approver of [null, '', 'x', 0, false, [], {}, { x: k2.x }, { x: '0x', y: k2.y }, { x: k2.x, y: 'zz' }, { x: k2.x, y: `${k2.y}00` }, { x: '0x0', y: k2.y }, { x: toHex(0n, { size: 32 }), y: k2.y }, { x: k2.x, y: toHex(0n, { size: 32 }) }]) {
          for (const [route, body] of [['transfer/prepare', { to: TO, amountUsdc: '1000000' }], ['guardian/cancel/prepare', {}]] as const) expect([approver, route, await post({ ...ctx, approver }, route, body)]).toEqual([approver, route, { status: 400, code: 'BAD_REQUEST' }])
        }
        expect(await post(byK2, 'transfer/prepare', { to: TO, amountUsdc: '1000000' })).toMatchObject({ status: 200 })
      })
      // The operator of a test before this one can still be settling its own transactions: that is not of these requests.
      expect(out.logged.filter((l) => !l.startsWith('[settle] '))).toEqual([])
    } finally {
      server.stop(true)
    }
    // An account this operator sees for the first time, whatever its first request names, the flag on or off.
    for (const [approver, cfg] of [[null, flag([])], [k2, flag([])], [k2, ON]] as const) {
      const f = world(0n, cfg)
      expect(f.state.accounts.k).toBeUndefined()
      f.op.account({ ...ctx, approver } as AccountContext)
      expect(f.state.accounts.k!.ctx).toEqual(ctx)
      expect('approver' in f.state.accounts.k!.ctx).toBe(false)
    }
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

  test('sent once already, and its passkey cannot approve any more: left to the chain, never failed as not sent; the copy that landed starts the account', async () => {
    const removed = (w: ReturnType<typeof safeOf>) => void (w.knobs.owners = [SHARED])
    const unseen = (w: ReturnType<typeof safeOf>) => void w.knobs.code.set(P2.toLowerCase(), '0x').set(SIGNER_FACTORY.toLowerCase(), '0x')
    for (const [when, change] of [['first check', removed], ['first check', unseen], ['preflight', removed], ['after the simulation', removed]] as const) {
      const a = await armed()
      // Handed to a provider that answers with an error: it may have gone out.
      const relayer = a.w.relayer as unknown as { send: (tx: { to: string; data?: Hex }, onSent?: unknown, onSending?: (wei: bigint, signed: { hash: Hex; nonce: number }) => void, ...x: unknown[]) => Promise<unknown> }
      const send = relayer.send
      relayer.send = async (tx, onSent, onSending, ...x) => {
        if (!tx.data) return send(tx, onSent, onSending, ...x)
        a.w.sent.push(tx as never)
        onSending?.(0n, { hash: toHex(7n, { size: 32 }), nonce: 4 })
        throw Object.assign(new Error('Missing or invalid parameters.'), { code: -32000 })
      }
      await fire(a.op, a.acc, 5_000_000n)
      expect(a.acc.armed!.execSent).toBe(true)
      expect(a.w.sent.at(-1)!.to).toBe(SAFE)
      relayer.send = send
      a.w.sent.length = 0
      delete a.acc.armed!.retryAt
      if (when === 'first check') change(a.w)
      else if (when === 'after the simulation') a.w.knobs.afterSim = () => change(a.w)
      else {
        const real = a.op as unknown as { approverForSend(...x: unknown[]): Promise<unknown> }
        const forSend = real.approverForSend.bind(a.op)
        let n = 0
        real.approverForSend = (...x) => (n++ === 1 && change(a.w), forSend(...x))
      }
      await fire(a.op, a.acc, 5_000_000n)
      expect(a.w.sent).toHaveLength(0)
      expect(a.acc.ops.at(-1)).toMatchObject({ state: 'failed', code: 'OWNER_TX_ERROR' })
      expect(a.acc.armed).toBeUndefined()
      // The copy sent before the passkey was removed is on the chain, and its permissions are enabled.
      const { opId, safeTxHash, ownerGrants } = a.acc.ops.at(-1) as StoredOp
      for (const g of ownerGrants!) a.w.knobs.reenabled.add(g.permissionId.toLowerCase())
      ;(a.op as unknown as { startLoop(x: AccountState): void }).startLoop = () => {}
      a.w.chain.nonce = 1n
      a.w.knobs.blockHead = 200n
      a.w.knobs.safeLogs = [{ topics: [EXECUTION_SUCCESS_TOPIC, safeTxHash!], data: `0x${'0'.repeat(64)}`, transactionHash: toHex(7n, { size: 32 }), blockNumber: 150n }]
      await quiet(() => a.op.reconcileOwner(a.acc))
      expect(a.acc.ops.find((o) => o.opId === opId)).toMatchObject({ state: 'confirmed' })
      expect(a.acc.active).toBe(true)
    }
  })

  test('the flag turned off meanwhile: kept, not sent', async () => {
    const a = await armed(flag([]))
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.armed).toBeDefined()
    expect(a.w.sent).toHaveLength(0)
  })

  test('owners that cannot be read, before it is prepared or right before the send: it stays armed, whoever approved it, and runs later', async () => {
    const rcs16 = () => armedByK1([P1, P2], ON)
    for (const [make, owners] of [[() => armed(), [P2, SHARED]], [rcs16, [P1, P2]]] as const) {
      for (const late of [false, true]) {
        const a = await make()
        const down = () => void (a.w.knobs.owners = 'down')
        if (late) a.w.knobs.afterSim = down
        else down()
        await fire(a.op, a.acc, 5_000_000n)
        expect(a.w.sent).toHaveLength(0)
        expect(a.acc.armed).toBeDefined()
        expect(a.acc.ops.at(-1)).toMatchObject({ state: 'proposed', code: 'ARMED' })
        a.w.knobs.owners = [...owners]
        delete a.acc.armed!.retryAt
        await fire(a.op, a.acc, 5_000_000n)
        expect(a.acc.active).toBe(true)
      }
    }
  })

  test('the flag turned off and its reserve swap past its deadline: dropped, not kept for a day that cannot come', async () => {
    const a = await armed(flag([]))
    a.acc.armed!.reserveDeadline = '1'
    await fire(a.op, a.acc, 5_000_000n)
    expect(a.acc.armed).toBeUndefined()
    expect(a.acc.ops.at(-1)).toMatchObject({ state: 'failed', code: 'RESERVE_SWAP_EXPIRED' })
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

// otto/mamoru#613 (first gate, spec 018 RC-50): an account that lives on its second passkey stays in scope with the flag's own
// boolean false. What decides is the list the Worker serves, through the operator's own pull and its own `inScope`.
describe('approve_any_passkey served with its boolean false and a list, as the Worker serves a scope', () => {
  const pulled = (scopedFlags: Record<string, unknown>): Partial<OperatorConfig> => {
    const p = checkPayload({ versions: [], betaAccounts: [], servedAt: '2026-12-23T12:00:00.000Z', flags: { ...allFlagsOff(), second_passkey_live: true, approve_any_passkey: false }, scopedFlags }, null)
    expect(p.flags.approve_any_passkey).toBe(false)
    return { opsFlags: () => p.flags, opsScopedFlags: () => p.scopedFlags }
  }

  test('named by its key or by its Safe: K2 approves, with the first passkey still an owner or gone', async () => {
    for (const scope of [['someone-else', 'K'], [SAFE]])
      for (const owners of [[P2, SHARED], [P2]]) {
        const w = safeOf(owners, pulled({ approve_any_passkey: scope }))
        const t = await transfer(w.op, byK2)
        expect((await quiet(() => w.op.submit(byK2, 'transfer', sign(t, K2)))).out).toMatchObject({ state: 'confirmed' })
        expect(signerOfExec(w.sent[0]!.data!)).toBe(P2)
      }
  })

  test('off (no entry), or a list without it: K2 does not approve', async () => {
    for (const scoped of [{}, { approve_any_passkey: ['someone-else'] }, { approve_any_passkey: [] }]) {
      const w = safeOf([P2, SHARED], pulled(scoped))
      const t = await transfer(w.op, byK2)
      w.knobs.sim = 'revert'
      expect((await quiet(() => refusal(w.op.submit(byK2, 'transfer', sign(t, K2))))).out).toEqual({ status: 400, code: 'BAD_SIGNATURE' })
      expect(w.sent).toHaveLength(0)
    }
  })
})
