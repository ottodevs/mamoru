// otto/mamoru#680: an app that lost the answer to an approval asks what came of it by its id: sent, in hand, or never. Over the real
// server, operator and BridgeOut, with fake chains (owner-world.ts for Base, `ethereum` below).
import { afterAll, describe, expect, test } from 'bun:test'
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encodeEventTopics, erc20Abi, toHex, type Hex } from 'viem'
import { isOpView, readApproval, type AccountContext, type Address, type ApprovalAnswer, type OpView, type OwnerTxToSign } from '@mamoru/domain'
import { address, ethereumRegistry } from '@mamoru/registry'
import { accountSetup, counterfactualAddress } from '@mamoru/account/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { pinTestA1 } from '../../../packages/account/one-auth/pin-fixture.ts'
import { approvalAsked, approvalId, InHand, preparedAt } from '../src/approvals.ts'
import { bootOperator } from '../src/boot.ts'
import { BridgeOut, ENDED_KEPT, keptMoves, L1_USDC, type AccountAbstraction } from '../src/bridge-out.ts'
import { Operator } from '../src/operator.ts'
import { StateStore } from '../src/state.ts'
import { operatorSignature, startServer } from '../src/server.ts'
import { ctx, passkey, quiet, sign, TO, world } from './owner-world.ts'

const DAY = 86_400_000
const SECRET = 'test-operator-secret'
const NEVER: ApprovalAnswer = { state: 'never' }
/** Another account, as the Worker signs for it. */
const other: AccountContext = { ...ctx, accountKey: 'other', saltNonce: '680', address: counterfactualAddress(accountSetup(ctx.owners as Address[], 680n, webAuthnSigner(passkey.x, passkey.y))) }
const refusal = (p: Promise<unknown>) => p.then(() => null, (e: { status?: number; code?: string }) => ({ status: e.status, code: e.code }))

/** Ethereum: the account's Safe there with 150 USDC and 1 ETH, and BridgeOut's relayer. */
function ethereum(o: { dir?: string; userOps?: boolean } = {}) {
  const dir = o.dir ?? mkdtempSync(join(tmpdir(), 'mamoru-asked-l1-'))
  const s = { at: Date.now(), nonce: 0n, sends: 0, /** Runs as something is about to leave. */ leaves: null as (() => void) | null, unsigned: false }
  const l1 = {
    getBalance: async () => 10n ** 18n,
    getGasPrice: async () => 1_000_000n,
    estimateFeesPerGas: async () => ({ maxFeePerGas: 1_000_000n, maxPriorityFeePerGas: 1_000_000n }),
    getBlockNumber: async () => 100n,
    getBlock: async () => ({ number: 100n, hash: toHex(100n, { size: 32 }), timestamp: BigInt(Math.floor(s.at / 1000)) }),
    getTransactionCount: async () => 99,
    estimateGas: async () => 90_000n,
    getLogs: async () => [],
    getTransactionReceipt: async () => Promise.reject(new Error('none')),
    getCode: async () => '0x60',
    simulateContract: async () => ({ result: [3_000_000_000n, 0n, 0, 0n] }),
    call: async () => ({ data: toHex(1n, { size: 32 }) }),
    readContract: async ({ functionName, address: at }: { functionName: string; address: string }) => {
      if (functionName === 'getOwners') return ctx.owners
      if (functionName === 'getThreshold') return 1n
      if (functionName === 'balanceOf') return at.toLowerCase() === L1_USDC.toLowerCase() ? 150_000_000n : 0n
      if (functionName === 'nonce') return s.nonce
      if (functionName === 'getNonce') return 0n
      if (functionName === 'latestRoundData') return [1n, 300_000_000_000n, 0n, BigInt(Math.floor(s.at / 1000)), 1n]
      if (functionName === 'getPermissionIDs') return []
      if (functionName === 'isPermissionEnabled') return true
      throw new Error(functionName)
    },
  }
  const leaves = () => {
    s.leaves?.()
    s.sends++
  }
  const relayer = {
    address: `0x${'7'.repeat(40)}` as Address,
    send: async (_tx: unknown, onSent?: (h: Hex) => void, _?: unknown, onSigned?: (h: Hex, n: number) => void) => {
      if (s.unsigned) throw new Error('HTTP 503')
      leaves()
      const hash = toHex(s.sends, { size: 32 })
      onSigned?.(hash, s.sends)
      onSent?.(hash)
      s.nonce++
      return { hash, receipt: { status: 'success', gasUsed: 100_000n, effectiveGasPrice: 1_000_000n, blockNumber: 90n, logs: [arrives] } as never }
    },
  }
  // Enough USDC for any conversion, in each receipt.
  const arrives = { address: L1_USDC, topics: encodeEventTopics({ abi: erc20Abi, eventName: 'Transfer', args: { from: TO, to: ctx.address as Address } }), data: toHex(10n ** 12n, { size: 32 }) }
  const fields = { paymaster: address('EntryPointV07', ethereumRegistry), paymasterVerificationGasLimit: 100_000n, paymasterPostOpGasLimit: 50_000n, paymasterData: '0x' as Hex }
  const aa = {
    bundler: { gasPrice: async () => null, estimate: async () => null, send: async () => (leaves(), Promise.reject(new Error('the bundler stopped answering'))), receipt: async () => null },
    paymaster: { name: 'fake', quote: async () => ({ paymaster: fields.paymaster, token: L1_USDC, exchangeRate: 3_000_000_000n, postOpGas: 50_000n }), stub: async () => fields, data: async () => fields, check: () => {} },
  } as unknown as AccountAbstraction
  const quote = async (url: unknown) => {
    const now = Math.floor(s.at / 1000)
    const amount = BigInt(new URL(String(url)).searchParams.get('amount')!)
    return Response.json({ outputAmount: (amount - 19_134n).toString(), totalRelayFee: { total: '19134' }, timestamp: String(now - 30), fillDeadline: String(now + 14_400), exclusiveRelayer: `0x${'0'.repeat(40)}`, exclusivityDeadline: 0, spokePoolAddress: '0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5' })
  }
  const boot = () => {
    const bo = new BridgeOut(l1 as never, relayer, dir, quote as never, () => s.at, undefined, () => true, o.userOps ? aa : null)
    bo.sleep = async () => {}
    bo.siblingCapUsd = () => 1_000_000_000n
    bo.siblingInScope = () => true
    bo.siblingGuardians = async () => null
    bo.homeOwnersNow = async (c) => c.owners as Address[]
    return bo
  }
  return { bo: boot(), boot, s, dir, file: join(dir, 'bridge-out.json'), journal: () => JSON.parse(readFileSync(join(dir, 'bridge-out.json'), 'utf8')) }
}
type E = ReturnType<typeof ethereum>

function served(op: Operator, bridgeOut: BridgeOut | null, admission = {}) {
  const server = startServer(op, { secret: SECRET, hostname: '127.0.0.1', port: 0, rpcMetrics: { snapshot: () => ({}) } as never, gitSha: 'abc', bootedAt: Date.now(), bridgeOut, admission })
  return at(`http://127.0.0.1:${server.port}`, () => server.stop(true))
}
function at(origin: string, stop: () => unknown) {
  const call = async (path: string, body: unknown, c: AccountContext = ctx, o: { secret?: string; method?: string; key?: string } = {}) => {
    const url = `/api/accounts/${o.key ?? c.accountKey}/${path}`
    const method = o.method ?? 'POST'
    const text = method === 'POST' ? JSON.stringify(body) : ''
    const header = Buffer.from(JSON.stringify(c)).toString('base64url')
    const ts = Math.floor(Date.now() / 1000).toString()
    const res = await fetch(`${origin}${url}`, { method, headers: { 'x-mamoru-account': header, 'x-mamoru-ts': ts, 'x-mamoru-sig': operatorSignature(o.secret ?? SECRET, method, url, header, text, ts) }, ...(text ? { body: text } : {}) })
    return { status: res.status, body: (await res.json()) as Record<string, unknown> }
  }
  return { call, ask: (prepareId: unknown, c?: AccountContext) => call('approval', { prepareId }, c), stop }
}
async function over<T>(at: ReturnType<typeof served>, f: (at: ReturnType<typeof served>) => Promise<T>): Promise<T> {
  try {
    return (await quiet(() => f(at))).out
  } finally {
    at.stop()
  }
}

type W = ReturnType<typeof world>
type Flow = { name: string; path: string; usdc?: bigint; userOps?: true; before?: (w: W) => Promise<unknown>; prepare: (w: W, e: E) => Promise<{ prepareId: string; safeTxHash: Hex }>; kind: string }
const started = async ({ op }: W) => op.submit(ctx, 'activate', sign(await op.prepareActivate(ctx)))
/** What the change of strategy, the sale on Monad and the return home are at their submit: prepared as the renewal, withdrawal or stop that they run as. */
type Inside = { prepared: Map<string, Record<string, unknown>>; strategyMoveTarget: () => Promise<unknown> }
const as = async (w: W, tx: Promise<OwnerTxToSign>, of: Record<string, unknown>) => {
  const t = await tx
  const inside = w.op as unknown as Inside
  Object.assign(inside.prepared.get(t.prepareId)!, of)
  // Who may choose it is the Worker's and its own tests' (strategy-move-618.test.ts).
  inside.strategyMoveTarget = async () => ({})
  return t
}
const FLOWS: Flow[] = [
  { name: 'a start', path: 'activate', prepare: ({ op }) => op.prepareActivate(ctx), kind: 'activate' },
  { name: 'a start that waits for its money', path: 'activate', usdc: 0n, prepare: ({ op }) => op.prepareActivate(ctx), kind: 'activate' },
  { name: 'a withdrawal', path: 'transfer', before: started, prepare: async ({ op }) => (await op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx, kind: 'transfer' },
  { name: 'a stop', path: 'stop', before: started, prepare: ({ op }) => op.prepareStop(ctx), kind: 'exit' },
  { name: 'a renewal', path: 'renew', before: started, prepare: ({ op }) => op.prepareRenew(ctx), kind: 'renew' },
  { name: 'a change of strategy', path: 'strategy-move', before: started, prepare: (w) => as(w, w.op.prepareRenew(ctx), { strategyMove: {} }), kind: 'renew' },
  { name: 'a sale on Monad', path: 'monad-sell', before: started, prepare: (w) => as(w, w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' }).then((p) => p.ownerTx), { monadSell: { input: {}, safeTxHash: '0x' } }), kind: 'reduce' },
  { name: 'a return home', path: 'return-home', before: started, prepare: (w) => as(w, w.op.prepareStop(ctx), { returnHome: { input: {}, safeTxHash: '0x' } }), kind: 'exit' },
  { name: 'a move from Ethereum', path: 'bridge-out', prepare: (_, { bo }) => bo.prepare(ctx), kind: 'bridge-out' },
  { name: 'a move from Ethereum paid in USDC', path: 'bridge-out', userOps: true, prepare: (_, { bo }) => bo.prepare(ctx), kind: 'bridge-out' },
  { name: 'a conversion on Ethereum', path: 'eth-convert', prepare: (_, { bo }) => bo.prepareConvert(ctx), kind: 'eth-convert' },
  { name: 'the Safe on Ethereum', path: 'ethereum-sibling', prepare: (_, { bo }) => bo.prepareSibling(ctx), kind: 'ethereum-sibling' },
]
/** What Home sends, and has in the history from its signature on. */
const HOME = ['activate', 'transfer', 'stop', 'renew']
/** The operator as it would start from what was last saved, whatever this one has in memory. */
function saving(w: W): () => Operator {
  const dir = mkdtempSync(join(tmpdir(), 'mamoru-asked-'))
  const file = new StateStore(dir)
  ;(w.op as unknown as { store: { save: () => void } }).store.save = () => (Object.assign(file.state, w.state), file.save())
  return () => new Operator(w.op.cfg, w.client, w.relayer, new StateStore(dir))
}
/** A flow with its approval asked for. */
async function asked(f: Flow) {
  const w = world(f.usdc ?? 10_000_000n)
  const again = saving(w)
  const e = ethereum({ userOps: f.userOps })
  const { out: t } = await quiet(async () => (await f.before?.(w), f.prepare(w, e)))
  w.sent.length = 0
  return { w, e, t, again, sent: () => w.sent.length + e.s.sends }
}
const kindOf = (a: unknown): string | undefined => {
  const v = a as { op?: { kind: string }; move?: { kind: string } }
  return v.op?.kind ?? v.move?.kind
}
/** With the V4 stack that the Safe on Ethereum needs. */
const pinned = (f: () => Promise<unknown>) => async () => {
  const unpin = pinTestA1(ethereumRegistry)
  try {
    await f()
  } finally {
    unpin()
  }
}

describe('what came of an approval', () => {
  for (const f of FLOWS) {
    test(`${f.name}: known from before anything leaves, and after a restart`, pinned(async () => {
      const { w, e, t, again, sent } = await asked(f)
      const during: unknown[] = []
      // What a new process would answer from the disk, as the first send is about to leave.
      const look = () => {
        during.push(approvalAsked(ctx, t.prepareId, again(), e.boot(), new InHand()))
      }
      w.knobs.onExec = look
      e.s.leaves = look
      await over(served(w.op, e.bo), async ({ call, ask }) => {
        const answer = await call(f.path, sign(t as OwnerTxToSign))
        // What is taken says whose it is, a move too.
        expect([answer.status, answer.body.prepareId]).toEqual([200, t.prepareId])
        // The app keeps the answer to what Home sends as a row of the history, where it is one (otto/mamoru#682).
        if (HOME.includes(f.path)) expect([isOpView(answer.body), answer.body.kind]).toEqual([true, f.kind])
        if (f.usdc !== 0n) expect(sent()).toBeGreaterThan(0)
        for (const d of during) expect([d, kindOf(d)]).toMatchObject([{ state: 'sent', prepareId: t.prepareId }, f.kind])
        if (f.usdc !== 0n) expect(during.length).toBeGreaterThan(0)
        const a = await ask(t.prepareId)
        expect(a.status).toBe(200)
        expect(readApproval(a.body, t.prepareId)).toEqual(a.body as ApprovalAnswer)
        expect(kindOf(a.body)).toBe(f.kind)
      })
      expect(approvalAsked(ctx, t.prepareId, again(), e.boot(), new InHand())).toMatchObject({ state: 'sent', prepareId: t.prepareId })
    }))

    test(`${f.name}: the question first, and the approval is taken no more, now or later`, pinned(async () => {
      const { w, e, t, again, sent } = await asked(f)
      await over(served(w.op, e.bo), async ({ call, ask }) => {
        expect(await ask(t.prepareId)).toEqual({ status: 200, body: NEVER })
        expect(await call(f.path, sign(t as OwnerTxToSign))).toMatchObject({ status: 404 })
        expect(await ask(t.prepareId)).toEqual({ status: 200, body: NEVER })
      })
      expect(sent()).toBe(0)
      // A restart forgets what was prepared, and nothing was written down.
      expect(approvalAsked(ctx, t.prepareId, again(), e.boot(), new InHand())).toEqual(NEVER)
    }))

    test(`${f.name}: the approval first, and no question while it is worked on says never`, pinned(async () => {
      const { w, e, t, sent } = await asked(f)
      const hands = new InHand()
      const ask = () => approvalAsked(ctx, t.prepareId, w.op, e.bo, hands).state
      const submit: () => Promise<unknown> = { activate: () => w.op.submit(ctx, 'activate', g), transfer: () => w.op.submit(ctx, 'transfer', g), stop: () => w.op.submit(ctx, 'stop', g), renew: () => w.op.submit(ctx, 'renew', g), 'strategy-move': () => w.op.submitStrategyMove(ctx, g), 'monad-sell': () => w.op.submitMonadSell(ctx, g), 'return-home': () => w.op.submit(ctx, 'stop', g), 'bridge-out': () => e.bo.submit(ctx, g), 'eth-convert': () => e.bo.submitConvert(ctx, g), 'ethereum-sibling': () => e.bo.submitSibling(ctx, g) }[f.path]!
      const g = sign(t as OwnerTxToSign)
      const seen: string[] = []
      await quiet(async () => {
        let done = false
        const run = hands.during(ctx.accountKey, t.prepareId, submit).catch(() => null).finally(() => void (done = true))
        // In the same turn as the submit, and in each one until it answers.
        for (let i = 0; !done; i++) {
          seen.push(ask())
          await (i % 50 ? Promise.resolve() : Bun.sleep(0))
        }
        seen.push(ask())
        await run
      })
      expect(seen[0]).toBe('in-hand')
      expect(seen.at(-1)).toBe('sent')
      expect(new Set(seen)).toEqual(new Set(['in-hand', 'sent']))
      if (f.usdc !== 0n) expect(sent()).toBeGreaterThan(0)
    }))

    test(`${f.name}: sent and asked together, one of them wins`, pinned(async () => {
      for (const first of ['submit', 'ask']) {
        const { w, e, t, sent } = await asked(f)
        await over(served(w.op, e.bo), async ({ call, ask }) => {
          const submit = () => call(f.path, sign(t as OwnerTxToSign))
          const asks = () => Promise.all(Array.from({ length: 8 }, () => ask(t.prepareId)))
          const [answers, answer] = first === 'ask' ? await Promise.all([asks(), submit()]) : await Promise.all([submit(), asks()]).then(([a, b]) => [b, a] as const)
          const never = answers.some((a) => a.body.state === 'never')
          expect(never).toBe(answer.status === 404)
          if (never) expect(sent()).toBe(0)
          expect((await ask(t.prepareId)).body.state).toBe(never ? 'never' : 'sent')
        })
      }
    }))
  }

  test('each of the ten submits is in hand until it answers', async () => {
    const paths = ['activate', 'transfer', 'stop', 'renew', 'strategy-move', 'return-home', 'monad-sell', 'bridge-out', 'eth-convert', 'ethereum-sibling']
    let go = () => {}
    const held = async () => {
      await new Promise<void>((r) => (go = r))
      return {}
    }
    const none = { approvalSent: () => null, dropApproval: () => {}, mayHaveSent: () => false }
    const op = { submit: held, submitStrategyMove: held, submitMonadSell: held, ...none } as unknown as Operator
    const bridge = { submit: held, submitConvert: held, submitSibling: held, ...none } as unknown as BridgeOut
    await over(served(op, bridge), async ({ call, ask }) => {
      for (const path of paths) {
        const id = approvalId()
        const submit = call(path, { prepareId: id })
        await Bun.sleep(20)
        expect([path, (await ask(id)).body]).toEqual([path, { state: 'in-hand' }])
        expect((await ask(approvalId())).body).toEqual(NEVER)
        expect((await ask(id, other)).body).toEqual(NEVER)
        go()
        expect((await submit).status).toBe(200)
        expect([path, (await ask(id)).body]).toEqual([path, NEVER])
      }
    })
  })

  test('one that the operator refused and keeps is closed by the question', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const t = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await over(served(w.op, null, { maxInFlightPerAccount: 0 }), async ({ call, ask }) => {
      // Refused at the door: it is as prepared as before. And the question needs no place of its own.
      expect(await call('transfer', sign(t))).toMatchObject({ status: 429, body: { code: 'ACCOUNT_BUSY' } })
      expect((await ask(t.prepareId)).body).toEqual(NEVER)
    })
    expect(await refusal(w.op.submit(ctx, 'transfer', sign(t)))).toEqual({ status: 404, code: 'PREPARE_UNKNOWN' })
    expect(w.sent).toEqual([])
  })

  test('one that failed was sent, and says so', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    w.knobs.execOk = false
    const t = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await over(served(w.op, null), async ({ call, ask }) => {
      await call('transfer', sign(t))
      expect((await ask(t.prepareId)).body).toMatchObject({ state: 'sent', prepareId: t.prepareId, op: { kind: 'transfer', state: 'failed' } })
    })
  })
})

test('the operation that is answered is the one that the history shows, and not what is stored of it', async () => {
  const w = world(10_000_000n)
  const { out: t } = await quiet(async () => {
    await started(w)
    const tx = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await w.op.submit(ctx, 'transfer', sign(tx))
    return tx
  })
  const stored = w.state.accounts.k!.ops.find((o) => o.prepareId === t.prepareId)! as OpView
  Object.assign(stored, { bridge: { state: 'sent' }, choice: { id: 7, strategy: 'vault' } })
  Object.assign(w.op.cfg, { bridgeMonad: { view: () => ({ state: 'minted' }), pending: () => false }, strategies: { heldChoiceOf: () => ({ id: 7, strategy: 'vault' }) } })
  const shown = w.op.ops(ctx, null).ops.find((o) => o.prepareId === t.prepareId)
  expect(shown).toMatchObject({ bridge: { state: 'minted' }, choice: { running: true } })
  expect(approvalAsked(ctx, t.prepareId, w.op, null, new InHand())).toEqual({ state: 'sent', prepareId: t.prepareId, op: shown! })
})

describe('which approval', () => {
  test('of another account, malformed or never prepared: the same answer, and the one of its owner goes on', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const e = ethereum()
    const mine = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    const { out: move } = await quiet(() => e.bo.prepare(ctx))
    await over(served(w.op, e.bo), async ({ call, ask }) => {
      const answers = []
      for (const id of [mine.prepareId, move.prepareId, approvalId(), '', 'x', `${mine.prepareId}0`, mine.prepareId.toUpperCase().replace(/^0/, 'G'), null, undefined, 7, {}, [mine.prepareId], '__proto__', 'a'.repeat(900)]) answers.push(await ask(id, other))
      expect(new Set(answers.map((a) => JSON.stringify(a)))).toEqual(new Set([JSON.stringify({ status: 200, body: NEVER })]))
      // Sent, and it is still nobody else's.
      expect((await call('transfer', sign(mine))).status).toBe(200)
      expect((await call('bridge-out', sign(move as never))).status).toBe(200)
      expect((await ask(mine.prepareId, other)).body).toEqual(NEVER)
      expect((await ask(move.prepareId, other)).body).toEqual(NEVER)
      expect((await ask(mine.prepareId)).body.state).toBe('sent')
      expect((await ask(move.prepareId)).body.state).toBe('sent')
    })
  })

  test('only the one that is asked about is closed', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const e = ethereum()
    const [a, b] = [(await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx, (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '2000000' })).ownerTx]
    const { out: moves } = await quiet(async () => [await e.bo.prepare(ctx), await e.bo.prepare(ctx), await e.bo.prepareConvert(ctx)])
    await over(served(w.op, e.bo), async ({ call, ask }) => {
      expect((await ask(a.prepareId)).body).toEqual(NEVER)
      expect((await ask(moves[0]!.prepareId)).body).toEqual(NEVER)
      expect((await call('transfer', sign(a))).status).toBe(404)
      expect((await call('bridge-out', sign(moves[0] as never))).status).toBe(404)
      expect((await call('transfer', sign(b))).status).toBe(200)
      expect((await call('bridge-out', sign(moves[1] as never))).status).toBe(200)
    })
  })

  test('the route has the guards of a submit, and a limit of its own', async () => {
    const w = world(0n)
    await over(served(w.op, null), async ({ call, ask }) => {
      const body = { prepareId: approvalId() }
      expect((await call('approval', body, ctx, { secret: 'another' })).status).toBe(401)
      expect((await call('approval', body, ctx, { key: 'other' })).status).toBe(401)
      expect((await call('approval', body, ctx, { method: 'GET' })).status).toBe(405)
      const codes = []
      for (let i = 0; i < 61; i++) codes.push((await ask(body.prepareId)).status)
      // The GET above counted as one.
      expect(codes.filter((c) => c === 200)).toHaveLength(59)
      expect(codes.at(-1)).toBe(429)
      expect((await ask(body.prepareId, other)).status).toBe(200)
    })
  })

  test('an id says when it was prepared', async () => {
    const at = Date.parse('2027-01-01T10:00:00Z')
    expect(preparedAt(approvalId(at))).toBe(at)
    expect(approvalId(at)).not.toBe(approvalId(at))
    for (const id of ['', 'x', approvalId().slice(1), approvalId().toUpperCase().replace('0', 'A'), 'ab'.repeat(16)]) expect(preparedAt(id)).toBeNull()
  })

  test('the ones of an earlier version, and of what nobody asks about, are not "never"', () => {
    const w = world(0n)
    const id = 'ab'.repeat(16)
    const ask = () => approvalAsked(ctx, id, w.op, null, new InHand())
    const { prepared } = w.op as unknown as Inside
    prepared.set(id, { prepareId: id, accountKey: 'k' })
    expect(ask).toThrow(expect.objectContaining({ status: 409, code: 'APPROVAL_NOT_KEPT' }))
    // And it stays prepared: the question says nothing of it and takes nothing away.
    expect(prepared.has(id)).toBe(true)
  })
})

describe('a move from Ethereum that a later one was written over', () => {
  const ask = (bo: BridgeOut, id: string) => {
    try {
      return approvalAsked(ctx, id, world(0n).op, bo, new InHand())
    } catch (e) {
      return (e as { code: string }).code
    }
  }
  /** One that fails before it is signed, so the next one can go. */
  const failed = async (e: E, kind: 'bridge-out' | 'eth-convert' | 'ethereum-sibling') => {
    e.s.unsigned = true
    const t = kind === 'bridge-out' ? await e.bo.prepare(ctx) : kind === 'eth-convert' ? await e.bo.prepareConvert(ctx) : await e.bo.prepareSibling(ctx)
    const g = sign(t as never)
    await (kind === 'bridge-out' ? e.bo.submit(ctx, g) : kind === 'eth-convert' ? e.bo.submitConvert(ctx, g) : e.bo.submitSibling(ctx, g)).catch(() => null)
    e.s.unsigned = false
    return t.prepareId
  }

  for (const kind of ['bridge-out', 'eth-convert', 'ethereum-sibling'] as const)
    test(`${kind}: each one is known by its approval, also after a restart`, pinned(async () => {
      await quiet(async () => {
        const e = ethereum()
        const ids = [await failed(e, kind), await failed(e, kind), await failed(e, kind)]
        for (const bo of [e.bo, e.boot()]) for (const id of ids) expect(ask(bo, id)).toEqual({ state: 'sent', prepareId: id, move: { kind, state: 'failed' } })
        expect(e.journal().ended.by.k.rows.map((r: { id: string }) => r.id)).toEqual(ids.slice(0, 2))
        expect(ask(e.bo, approvalId(e.s.at))).toEqual(NEVER)
      })
    }))

  test('one that fell out of the list is not "never", and neither is what was prepared before it', async () => {
    await quiet(async () => {
      const e = ethereum()
      const t0 = e.s.at
      const old = Array.from({ length: ENDED_KEPT }, (_, i) => approvalId(t0 - (ENDED_KEPT - i) * DAY))
      const last = await failed(e, 'bridge-out')
      const j = e.journal()
      writeFileSync(e.file, JSON.stringify({ ...j, ended: { since: 0, by: { k: { rows: old.map((id) => ({ id, kind: 'bridge-out', state: 'failed' })) } } } }))
      e.bo = e.boot()
      expect(ask(e.bo, approvalId(t0 - 99 * DAY))).toEqual(NEVER)
      e.s.at += DAY
      await failed(e, 'bridge-out')
      for (const bo of [e.bo, e.boot()]) {
        expect(ask(bo, old[0]!)).toBe('APPROVAL_NOT_KEPT')
        expect(ask(bo, approvalId(t0 - 99 * DAY))).toBe('APPROVAL_NOT_KEPT')
        expect(ask(bo, old[1]!)).toMatchObject({ state: 'sent', move: { state: 'failed' } })
        expect(ask(bo, last)).toMatchObject({ state: 'sent' })
        expect(ask(bo, approvalId(t0))).toEqual(NEVER)
      }
      expect(e.journal().ended.by.k.rows).toHaveLength(ENDED_KEPT)
      // Of another account nothing was let go.
      expect(approvalAsked(other, old[0]!, world(0n).op, e.bo, new InHand())).toEqual(NEVER)
    })
  })

  test('an operator that starts without Ethereum: what it moved before is known, and of the rest up to what the journal says', async () => {
    await quiet(async () => {
      const e = ethereum()
      const ids = [await failed(e, 'bridge-out'), await failed(e, 'eth-convert'), await failed(e, 'bridge-out')]
      const now = Date.now()
      const at = (file?: unknown, when = now) => {
        if (file !== undefined) writeFileSync(e.file, typeof file === 'string' ? file : JSON.stringify(file))
        const moves = keptMoves(e.dir, when)
        return (id: string) => {
          try {
            const a = approvalAsked(ctx, id, world(0n).op, moves, new InHand())
            return 'move' in a ? a.move.kind : a.state
          } catch (x) {
            return (x as { code: string }).code
          }
        }
      }
      const j = e.journal()
      expect(ids.map(at())).toEqual(['bridge-out', 'eth-convert', 'bridge-out'])
      expect(at()(approvalId(now))).toBe('never')
      // Written by an earlier version, or unreadable: nothing is known up to now.
      const { ended: _, ...earlier } = j
      for (const file of [earlier, { ...j, ended: { since: 'x' } }, {}, 'null', '{', '']) for (const [when, says] of [[now - 1, 'APPROVAL_NOT_KEPT'], [now + 1, 'never']] as const) expect([file, at(file)(approvalId(when))]).toEqual([file, says])
      expect(ids.map(at(earlier))).toEqual(['APPROVAL_NOT_KEPT', 'eth-convert', 'bridge-out'])
      // It writes nothing: the one that starts with Ethereum again finds its journal as it was.
      expect(e.journal()).toEqual(earlier)
      expect(keptMoves(mkdtempSync(join(tmpdir(), 'mamoru-asked-none-')))).toBeNull()
    })
  })

  test('a journal that an earlier version wrote kept none: what was prepared until now is not "never"', async () => {
    await quiet(async () => {
      const e = ethereum()
      const before = await failed(e, 'bridge-out')
      const { ended: _, ...j } = e.journal()
      for (const file of [j, { ...j, ended: null }, { ...j, ended: { since: 'x', by: {} } }]) {
        writeFileSync(e.file, JSON.stringify(file))
        e.s.at += 1_000
        const lost = approvalId(e.s.at)
        const bo = e.boot()
        // Its last row is still there.
        expect(ask(bo, before)).toMatchObject({ state: 'sent' })
        expect(ask(bo, lost)).toBe('APPROVAL_NOT_KEPT')
        expect(ask(bo, approvalId(e.s.at + 1))).toEqual(NEVER)
        // It is written down at once: the next start does not move it.
        e.s.at += 1_000
        expect(ask(e.boot(), approvalId(e.s.at - 1))).toEqual(NEVER)
        expect(ask(e.boot(), lost)).toBe('APPROVAL_NOT_KEPT')
      }
    })
  })
})

describe('the operator as it starts', () => {
  const nodes: (() => void)[] = []
  afterAll(() => nodes.forEach((stop) => stop()))
  /** One of `chain`, with no RPC of Ethereum. */
  const boot = async (chain: number, policyId: string, stateDir: string) => {
    const says = (r: { id: number; method: string }) => ({ jsonrpc: '2.0', id: r.id, ...(r.method === 'eth_chainId' ? { result: toHex(chain) } : r.method === 'eth_getBalance' ? { result: '0x0' } : { error: { code: -32601, message: 'stub' } }) })
    const rpc = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: async (req) => ((b) => Response.json(Array.isArray(b) ? b.map(says) : says(b)))((await req.json()) as { id: number; method: string }) })
    const op = await bootOperator({ rpcUrl: `http://127.0.0.1:${rpc.port}/`, secret: SECRET, stateDir, port: 0, policyId })
    nodes.push(op.stop, () => rpc.stop(true))
    return at(op.url, () => {})
  }

  test('on Base with no Ethereum, a move that it sent is not "never"; on Monad, where there is none, what was not sent is', async () => {
    await quiet(async () => {
      const e = ethereum()
      const t = await e.bo.prepare(ctx)
      await e.bo.submit(ctx, sign(t as never))
      const dir = mkdtempSync(join(tmpdir(), 'mamoru-asked-boot-'))
      cpSync(e.file, join(dir, 'bridge-out.json'))
      const base = await boot(8453, 'conservador-live-v2', dir)
      expect((await base.ask(t.prepareId)).body).toMatchObject({ state: 'sent', move: { kind: 'bridge-out' } })
      expect((await base.call('bridge-out', sign(t as never))).status).toBe(404)
      const monad = await boot(143, 'lab-wmon-usdc-monad-v1', mkdtempSync(join(tmpdir(), 'mamoru-asked-monad-')))
      expect((await monad.ask(t.prepareId, { ...ctx, chainId: 143 })).body).toEqual(NEVER)
    })
  })
})
