// otto/mamoru#309 (b), security review of #227: after a failed enable, a new prepare + submit installs the new row (its
// l1Tx and every signed id), and the sibling gates hold inside the send path too.
import { afterAll, describe, expect, test } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeFunctionData, getAddress, toHex, type Hex } from 'viem'
import type { AccountContext, Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry, ethereumRegistry, safeAbi } from '@mamoru/registry'
import { oneAuthV4Deployment } from '@mamoru/policy'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { buildMigrateV4 } from '@mamoru/account/one-auth'
import { P256_N } from '@mamoru/account/live'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BridgeOut, type StoredSibling } from '../src/bridge-out.ts'
import { HttpError } from '../src/operator.ts'
import { pinTestA1, unpinA1 } from '../../../packages/account/one-auth/pin-fixture.ts'

const passkey = new SoftwarePasskey(PASSKEY_SCALARS.a1)
const owners = [address('SafeWebAuthnSharedSigner', baseRegistry)]
const saltNonce = 309n
const ctx: AccountContext = {
  accountKey: 'k',
  chainId: 8453,
  address: counterfactualAddress(accountSetup(owners, saltNonce, webAuthnSigner(passkey.x, passkey.y))),
  owners,
  saltNonce: saltNonce.toString(),
  passkey: { credentialId: 'u', x: toHex(passkey.x, { size: 32 }), y: toHex(passkey.y, { size: 32 }) },
}
const TX = `0x${'cd'.repeat(32)}` as Hex
const SUCCESS = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e'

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
function sign(t: { safeTxHash: Hex; prepareId: string }): OwnerSignature {
  const a = passkey.assert(t.safeTxHash)
  const s = randomBytes(1)[0]! & 1 ? P256_N - a.s : a.s
  return { prepareId: t.prepareId, authenticatorData: Buffer.from(a.authenticatorData.slice(2), 'hex').toString('base64url'), clientDataJSON: Buffer.from(a.clientDataJSON).toString('base64url'), signature: Buffer.from(der(a.r, s)).toString('base64url') }
}

function world(prior?: Partial<StoredSibling>) {
  const dir = mkdtempSync(join(tmpdir(), 'mamoru-sib-submit-'))
  writeFileSync(join(dir, 'bridge-out.json'), JSON.stringify({ routes: {}, spent: { day: '', wei: '0' }, moves: {}, ...(prior ? { siblings: { k: { id: 'old', safe: ctx.address, safeNonce: '0', safeTxHash: `0x${'11'.repeat(32)}`, permissionId: `0x${'aa'.repeat(32)}`, sessionKey: '0x0000000000000000000000000000000000000bbb', capUsdc: '1', fromBlock: '1', state: 'failed', signedIds: [`0x${'aa'.repeat(32)}`], at: new Date().toISOString(), ...prior } } } : {}) }))
  let enabled = false
  const l1 = {
    getBalance: async () => 55_000_000_000_000_000n,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (functionName === 'balanceOf') return 0n
      if (functionName === 'getPermissionIDs') return []
      if (functionName === 'isPermissionEnabled') return enabled
      if (functionName === 'nonce') return 0n
      throw new Error(functionName)
    },
    getCode: async () => '0x',
    getBlockNumber: async () => 100n,
    getGasPrice: async () => 1_000_000n,
    estimateGas: async () => 1_500_000n,
    call: async () => ({ data: `0x${'1'.padStart(64, '0')}` }),
  }
  const sent: string[] = []
  const relayer = {
    address: '0x0000000000000000000000000000000000000001' as const,
    send: async (tx: { to: Hex; data?: Hex }, onSent?: (h: Hex) => void, _s?: unknown, onSigned?: (h: Hex, n: number) => void) => {
      sent.push(tx.to)
      onSigned?.(TX, sent.length)
      onSent?.(TX)
      const exec = tx.to.toLowerCase() === ctx.address.toLowerCase()
      if (exec) enabled = true
      return { hash: TX, receipt: { status: 'success', gasUsed: 1n, effectiveGasPrice: 1n, logs: exec ? [{ address: ctx.address, topics: [SUCCESS, sentHash], data: '0x' }] : [] } as never }
    },
  }
  let sentHash: Hex = '0x'
  const bo = new BridgeOut({ ...l1, getBalanceOf: undefined } as never, relayer, dir, fetch, Date.now, undefined, () => true)
  bo.homeOwnersNow = async (c) => c.owners as Address[]
  ;(bo as unknown as { l1: { getBalance: () => Promise<bigint> } }).l1.getBalance = async () => 55_000_000_000_000_000n
  bo.siblingCapUsd = () => 1_000_000_000n
  bo.siblingInScope = () => true
  const unset = bo.siblingMayStart
  bo.siblingMayStart = async () => {}
  return { bo, sent, unset, journal: () => JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8')).siblings.k as StoredSibling, setHash: (h: Hex) => { sentHash = h } }
}

describe('#243 / #348: the ethereum sibling with and without V4 pinned on Ethereum', () => {
  test('the registry file pins T8 on Ethereum, so the sibling is offered once the account is in scope', () => {
    expect(oneAuthV4Deployment(ethereumRegistry)?.policy).toBe('0xCd278c96dC14d59ded497bE63c5c8E2De456f2d8')
    const w = world({})
    expect(w.bo.siblingView('k', ctx).offered).toBe(true)
    w.bo.siblingInScope = () => false
    expect(w.bo.siblingView('k', ctx).offered).toBe(false)
  })

  test('with no V4 pinned on Ethereum the endpoints answer SIBLING_NOT_OFFERED (404), so the one-approval screen falls back to plain Start', async () => {
    const restore = unpinA1(ethereumRegistry)
    try {
      expect(oneAuthV4Deployment(ethereumRegistry)).toBeNull()
      const w = world({})
      expect(w.bo.siblingView('k', ctx)).toEqual({ state: 'failed', offered: false, safe: ctx.address, sessionKey: '0x0000000000000000000000000000000000000bbb' })
      expect(new BridgeOut({} as never, { address: '0x0000000000000000000000000000000000000001', send: async () => { throw new Error('never') } } as never, mkdtempSync(join(tmpdir(), 'mamoru-sib-none-')), fetch, Date.now, undefined, () => true).siblingView('k', ctx)).toEqual({ state: 'none', offered: false })
      for (const call of [() => w.bo.prepareSibling(ctx), () => w.bo.submitSibling(ctx, { prepareId: 'x', authenticatorData: '', clientDataJSON: '', signature: '' })]) {
        const err = await call().then(() => null, (e) => e)
        expect(err).toBeInstanceOf(HttpError)
        expect((err as HttpError).status).toBe(404)
        expect((err as HttpError).code).toBe('SIBLING_NOT_OFFERED')
      }
      expect(w.sent).toEqual([])
    } finally {
      restore()
    }
  })
})

describe('sibling submit (a test A1 stack pinned on Ethereum)', () => {
  let unpin = () => {}
  const pinned = <T>(f: () => Promise<T>) => async () => {
    unpin = pinTestA1(ethereumRegistry)
    try {
      return await f()
    } finally {
      unpin()
    }
  }
  afterAll(() => unpin())
  test('after a failed enable, prepare + submit installs the new row: its l1Tx, and every signed id kept', pinned(async () => {
    const w = world({})
    const p = await w.bo.prepareSibling(ctx)
    w.setHash(p.safeTxHash)
    const v = await w.bo.submitSibling(ctx, sign(p))
    expect(v.state).toBe('done')
    const row = w.journal()
    expect(row.id).toBe(p.prepareId)
    expect(row.l1Tx).toBe(TX)
    expect(row.signedIds).toContain(`0x${'aa'.repeat(32)}`)
    expect(row.signedIds!.length).toBe(2)
    expect(w.sent.length).toBe(2) // deploy, then the enable
  }))

  test('#508: a sibling set up after a backup owner on Base adds it in the same Safe tx; checked again at submit under the owner-set lock', pinned(async () => {
    const B = getAddress(`0x${'b'.repeat(40)}`) as Address
    const created = ctx.owners as Address[]
    // the home holds [backup, signer]: the sibling's tx adds the backup (it ends with the home's owners, in order)
    const w = world({})
    let home: Address[] | null = [B, ...created]
    w.bo.siblingHomeOwners = async () => home
    const held = new Set<string>()
    w.bo.ownerSetLock = (k) => (held.has(k) ? null : (held.add(k), () => void held.delete(k)))
    const p = await w.bo.prepareSibling(ctx)
    expect(p.built.input.addOwners).toEqual([B])
    expect(p.summary[0]).toContain(`Adds ${B} as an owner of your Safe on Ethereum`)
    const rebuilt = buildMigrateV4(p.built.input, ethereumRegistry)
    expect(rebuilt.safeTxHash).toBe(p.safeTxHash)
    expect(rebuilt.calls.filter((c) => c.to.toLowerCase() === ctx.address.toLowerCase()).map((c) => c.data)).toEqual([encodeFunctionData({ abi: safeAbi, functionName: 'addOwnerWithThreshold', args: [B, 1n] })])
    expect(w.bo.siblingStarted('k')).toBe(true) // a prepared sibling counts: no backup meanwhile
    // the home's owners changed between prepare and submit: refused, prepared again, nothing sent
    home = [getAddress(`0x${'c'.repeat(40)}`) as Address, B, ...created]
    const stale = await w.bo.submitSibling(ctx, sign(p)).then(() => null, (e) => e)
    expect((stale as HttpError).code).toBe('BRIDGE_STALE')
    expect(held.size).toBe(0)
    // unchanged home: no owner added, as before
    home = [...created]
    const q = await w.bo.prepareSibling(ctx)
    expect(q.built.input.addOwners).toBeUndefined()
    // the lock held elsewhere (a backup add on its way): refused, nothing sent
    held.add('k')
    const busy = await w.bo.submitSibling(ctx, sign(q)).then(() => null, (e) => e)
    expect((busy as HttpError).code).toBe('SIBLING_IN_PROGRESS')
    held.clear()
    // an owner removed or reordered on Base cannot be followed by adds: not offered; unreadable: retryable
    home = [B]
    expect(((await w.bo.prepareSibling(ctx).then(() => null, (e) => e)) as HttpError).code).toBe('SIBLING_NOT_OFFERED')
    home = null
    expect(((await w.bo.prepareSibling(ctx).then(() => null, (e) => e)) as HttpError).code).toBe('SIBLING_UNAVAILABLE')
    expect(w.sent).toEqual([])
  }))

  // Spec 018 RC-14.
  test('otto/mamoru#613: made only while the home has what its set-up creates: asked at the prepare, and again under the lock as the last thing before', pinned(async () => {
    const failed = async (p: Promise<unknown>) => ((await p.then(() => null, (e) => e)) as HttpError | null)?.code ?? 'OK'
    const refuses = (status: number, code: string) => async () => Promise.reject(new HttpError(status, code, 'no'))
    for (const [say, want] of [[refuses(404, 'SIBLING_NOT_OFFERED'), 'SIBLING_NOT_OFFERED'], [refuses(503, 'SIBLING_UNAVAILABLE'), 'SIBLING_UNAVAILABLE'], [null, 'SIBLING_UNAVAILABLE']] as const) {
      const w = world({})
      const before = w.journal()
      const p = await w.bo.prepareSibling(ctx)
      const held: string[] = []
      w.bo.ownerSetLock = (k) => (held.push(`${k} taken`), () => void held.push(`${k} let go`))
      w.bo.siblingMayStart = async (c, made) => (held.push(`${c.accountKey} asked`), (say ?? w.unset)(c, made))
      expect(await failed(w.bo.prepareSibling(ctx))).toBe(want)
      expect([await failed(w.bo.submitSibling(ctx, sign(p))), w.sent, w.journal()]).toEqual([want, [], before])
      expect(held).toEqual(['k asked', 'k taken', 'k asked', 'k let go'])
    }
  }))

  test('otto/mamoru#613: of one that is there it is asked whether Mamoru may start on it, at the prepare and right before its enable', pinned(async () => {
    const there = () => {
      const w = world({})
      const l1 = (w.bo as unknown as { l1: { getCode: () => Promise<Hex>; readContract: (a: { functionName: string }) => Promise<unknown> } }).l1
      const read = l1.readContract
      l1.getCode = async () => '0x60'
      l1.readContract = async (a) => (a.functionName === 'getOwners' ? [...owners] : a.functionName === 'getThreshold' ? 1n : read(a))
      const asked: [string, boolean][] = []
      const says = (ok: boolean) =>
        void (w.bo.siblingMayStart = async (c, made) => {
          asked.push([c.accountKey, made])
          if (!ok) throw new HttpError(409, 'SIBLING_FILE_THERE', 'no')
        })
      says(true)
      return { ...w, asked, says }
    }
    const w = there()
    const p = await w.bo.prepareSibling(ctx)
    w.setHash(p.safeTxHash)
    expect([(await w.bo.submitSibling(ctx, sign(p))).state, w.sent, w.asked]).toEqual(['done', [ctx.address], [['k', true], ['k', true]]])
    const no = there()
    const q = await no.bo.prepareSibling(ctx)
    const before = no.journal()
    no.says(false)
    for (const p of [no.bo.prepareSibling(ctx), no.bo.submitSibling(ctx, sign(q))]) expect(await p.then(() => 'OK', (e) => (e as HttpError).code)).toBe('SIBLING_FILE_THERE')
    expect([no.sent, no.journal()]).toEqual([[], before])
  }))

  test("otto/mamoru#613: it is asked before the relayer pays for the passkey's signer there, once more after it, and of that Safe once it is there", pinned(async () => {
    for (const [answers, want, order] of [
      [[true, true, true], 'OK', ['asked', 'signer', 'asked', 'made', 'asked there', 'enabled']],
      [[false], 'SIBLING_NOT_OFFERED', ['asked']],
      [[true, false], 'SIBLING_NOT_OFFERED', ['asked', 'signer', 'asked']],
      [[true, true, false], 'SIBLING_FAILED', ['asked', 'signer', 'asked', 'made', 'asked there']],
    ] as const) {
      const w = world({})
      const p = await w.bo.prepareSibling(ctx)
      w.setHash(p.safeTxHash)
      const seen: string[] = []
      const left: boolean[] = [...answers]
      const inside = w.bo as unknown as { approval: (...a: unknown[]) => Promise<{ signature: Hex; create: unknown }>; createFor: () => Promise<void>; relayer: { send: (tx: { to: Hex }, ...a: unknown[]) => Promise<unknown> } }
      const [approval, send] = [inside.approval.bind(w.bo), inside.relayer.send]
      inside.approval = async (...a) => ({ ...(await approval(...a)), create: {} })
      inside.createFor = async () => void seen.push('signer')
      inside.relayer.send = async (tx, ...a) => (seen.push(tx.to.toLowerCase() === ctx.address.toLowerCase() ? 'enabled' : 'made'), send(tx, ...a))
      w.bo.siblingMayStart = async (_, made) => {
        seen.push(made ? 'asked there' : 'asked')
        if (!left.shift()) throw new HttpError(404, 'SIBLING_NOT_OFFERED', 'no')
      }
      const got = await w.bo.submitSibling(ctx, sign(p)).then(() => 'OK', (e) => (e as HttpError).code)
      expect([got, seen]).toEqual([want, [...order]])
      // Made and not enabled: it can be asked for again, and then it is one that is there.
      expect([want, w.journal().state]).toEqual([want, want === 'OK' ? 'done' : 'failed'])
    }
  }))

  test('a live row blocks the send path itself, not only the prepare', pinned(async () => {
    const w = world({ state: 'unconfirmed', l1Tx: TX })
    const err = await w.bo.prepareSibling(ctx).then(() => null, (e) => e)
    expect(err).toBeInstanceOf(HttpError)
    expect((err as HttpError).code).toBe('SIBLING_IN_PROGRESS')
  }))
})
