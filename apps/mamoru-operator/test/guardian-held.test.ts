import { describe, expect, test } from 'bun:test'
import { getAddress, isAddressEqual, pad, toHex, type Hex, type PublicClient, type TransactionReceipt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { readGuardian, RECOVERY_MODULE, type GuardianClient, type GuardianRead } from '@mamoru/account/guardian'
import { approvingSigner, passkeyOwner } from '@mamoru/account/passkey-owner'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GUARDIAN_MAX_OWN, GUARDIAN_PREPARE_TTL_MS, GUARDIAN_SETUP_TTL_MS, GuardianRelay, type GuardianAccount, type GuardianAction } from '../src/guardian.ts'
import { approve } from './recovery-fork-world.ts'

// otto/mamoru#613: what the guardian relay holds and what it sends, as a model. Some tabs of one account prepare and send whatever they
// like, on a Safe that moves and through nodes that answer with a nonce it does not have, with an old state, or not at all. Every wait of
// the relay is a pause here, and a seed decides who goes on next, so a run that fails is the same run again:
//   GUARDIAN_HELD_SEED=<seed> bun test apps/mamoru-operator/test/guardian-held.test.ts
// The cases that reviews found, each with its own order, are in guardian.test.ts.

const SAFE = getAddress(`0x${'5a'.repeat(20)}`) as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const FILE = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba').address
const [first, second, stranger] = [PASSKEY_SCALARS.a1, PASSKEY_SCALARS.a2, `0x${'5a'.repeat(32)}` as Hex].map((s) => new SoftwarePasskey(s)) as [SoftwarePasskey, SoftwarePasskey, SoftwarePasskey]
const PROXY = passkeyOwner(second.x, second.y, baseRegistry).address
const EXECUTION_SUCCESS = '0x442e715f626346e8c54381002da614f62bee8d27386535b2521ec8540898556e'
const T0 = Date.parse('2026-12-04T10:00:00Z')

/** The Safe at one moment. */
type State = { nonce: bigint; enabled: boolean; guardians: Address[]; request: { executeAfter: bigint } | null }
/** What a tab got from a prepare. */
type Held = { id: string; action: GuardianAction; hash: Hex; nonce: bigint; expires: number; /** Which request it was, the last one if it was asked for again. */ asked: number; /** cancel only: the end of the recovery it was approved for. */ ends?: string }
/** Something a tab asked for, on its way. `lies`: how often its nodes are wrong. */
type Op = {
  n: number
  /** Hardly ever goes on: many that were asked for after it come back before it. */
  slow: boolean
  what: string
  lies: number
  wake: () => void
  idle: () => void
  ended: boolean
  answer?: unknown
  /** The chain, and what this one was told of it: whether it was right, and whether that was after its signature was looked at. */
  reads: { right: boolean; after: boolean; waits: boolean; nonce?: bigint; ends?: string; simulated?: true }[]
  signed: boolean
  /** Of a prepare. */
  action?: GuardianAction
  send?: { p: Held; good: boolean; version: number; own: number; gate: 'not asked' | 'yes' | 'no'; claimed: boolean; paid: boolean; sent: boolean; ran: boolean; recorded: boolean }
  /** How many reads it had when a passkey's proxy was created for it. */
  created?: number
}
/** `last`: the owner's own cancel, once a run: how many were sent, how many of the others could be, and how many had their place taken. */
const counted = { runs: 0, last: { sent: 0, stopped: 0, displaced: 0 }, full: 0, late: 0, sent: { setup: 0, cancel: 0, remove: 0, close: 0 }, refused: {} as Record<string, number> }

/** The same assertion each time: a run asks for the same few hashes, and signing is most of its time. */
const signatures = new Map<string, OwnerSignature>()
function sign(key: SoftwarePasskey, hash: Hex, prepareId: string): OwnerSignature {
  const at = `${key.x} ${hash}`
  if (!signatures.has(at)) signatures.set(at, approve(key, { safeTxHash: hash, prepareId }))
  return { ...signatures.get(at)!, prepareId }
}

/** What `readGuardian` says of each state, asked once. */
const said = new Map<string, GuardianRead>()

async function run(seed: number): Promise<void> {
  let s = seed
  /** mulberry32. */
  const rand = () => {
    s = (s + 0x6d2b79f5) | 0
    let t = Math.imul(s ^ (s >>> 15), 1 | s)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const below = (n: number) => Math.floor(rand() * n)
  const one = <T>(of: readonly T[]): T => of[below(of.length)]!
  const trace: string[] = []
  // Kept as well as thrown: the relay takes whatever its `send` throws for a send that failed.
  let broken: Error | null = null
  const must = (ok: unknown, what: string) => {
    if (ok) return
    broken ??= new Error(`seed ${seed}: ${what}\n${trace.join('\n')}`)
    throw broken
  }

  let clock = T0
  let version = 0
  let proxy = false
  const has = rand() < 0.6
  /** Runs whose nodes answer so many nonces that the cancels of one module fill their places. */
  const crowd = rand() < 0.25
  let chain: State = { nonce: BigInt(4 + below(3)), enabled: has || rand() < 0.5, guardians: has ? [FILE] : [], request: null }
  const past: State[] = [chain]
  const move = (what: string, to: Partial<State>) => {
    chain = { ...chain, ...to }
    past.push(chain)
    version++
    trace.push(`  chain: ${what}: nonce ${chain.nonce}, guardians ${chain.guardians.length}, ${chain.request ? 'a recovery waits' : 'none waits'}`)
  }
  let ends = 9_000n
  const recovery = () => move('a recovery starts', { request: { executeAfter: ++ends } })

  // One op runs at a time, from one pause to the next, so nothing but the seed decides the order.
  let running: Op | null = null
  const go = async (op: Op, start: () => void) => {
    const settled = new Promise<void>((r) => (op.idle = r))
    running = op
    start()
    await settled
    running = null
  }
  const pause = () => {
    const op = running!
    if (op.send?.gate === 'yes') op.send.gate = 'not asked'
    const on = new Promise<void>((r) => (op.wake = r))
    op.idle()
    return on
  }
  /** What a node says now to this op: how it is, or with its luck something else. Null: no answer. */
  const node = (op: Op): { state: State; right: boolean } | null => {
    if (rand() >= op.lies) return { state: chain, right: true }
    const kind = crowd ? 1 : below(3)
    return kind === 0 ? null : { state: kind === 1 ? { ...chain, nonce: BigInt(1 + below(30)) } : one(past), right: false }
  }
  const readOf = async (x: State, at?: Address): Promise<GuardianRead> => {
    const key = [x.nonce, x.enabled, x.guardians.length, x.request?.executeAfter, at].join()
    if (!said.has(key)) said.set(key, await readGuardian(clientOf(x), SAFE, baseRegistry, at))
    return said.get(key)!
  }
  const clientOf = (state: State): GuardianClient => ({
    getCode: async () => '0x6080',
    readContract: async ({ address: to, functionName, args }) => {
      const here = isAddressEqual(to, RECOVERY_MODULE)
      switch (functionName) {
        case 'getOwners':
          return [SIGNER, PROXY]
        case 'getThreshold':
          return 1n
        case 'nonce':
          return isAddressEqual(to, SAFE) ? state.nonce : 0n
        case 'getModulesPaginated':
          return [[...(state.enabled ? [RECOVERY_MODULE] : []), address('Safe7579', baseRegistry)], '0x0000000000000000000000000000000000000001']
        case 'getStorageAt':
          return pad('0x00', { size: 32 })
        case 'isModuleEnabled':
          return state.enabled && args![0] === RECOVERY_MODULE
        case 'getGuardians':
          return here ? state.guardians : []
        case 'threshold':
          return here && state.guardians.length ? 1n : 0n
        case 'getRecoveryRequest':
          return { guardiansApprovalCount: here && state.request ? 1n : 0n, newThreshold: here && state.request ? 1n : 0n, executeAfter: here && state.request ? state.request.executeAfter : 0n, newOwners: here && state.request ? [FILE] : [] }
        default:
          throw new Error(functionName)
      }
    },
  })

  const relay = new GuardianRelay({
    chainId: 8453,
    registry: baseRegistry,
    client: { getCode: async ({ address: a }: { address: Address }) => (isAddressEqual(a, PROXY) ? (proxy ? '0x6080' : '0x') : '0x6080') } as unknown as PublicClient,
    relayer: () => SAFE,
    now: () => clock,
    sleep: async () => {},
    send: async (tx, onSigned) => {
      const op = running!
      const it = op.send!
      const hash = pad(toHex(++version), { size: 32 })
      version--
      it.paid = true
      if (!isAddressEqual(tx.to, SAFE)) {
        op.created = op.reads.length
        await pause()
        proxy = true
        return { hash, receipt: { status: 'success', logs: [] } as unknown as TransactionReceipt }
      }
      must(it.good, `${op.what}: sent with a signature that is not good`)
      must(!sent.has(it.p.id), `${op.what}: sent twice`)
      const after = op.reads.filter((r) => r.after)
      must(after.length, `${op.what}: sent with no read after its signature was looked at`)
      if (op.created !== undefined) must(op.reads.length > op.created, `${op.what}: sent with no read after the proxy was created`)
      if (it.p.action !== 'cancel') must(!op.reads.some((r) => r.waits), `${op.what}: sent with a recovery seen waiting`)
      else {
        const seen = after.findLast((r) => !r.simulated)
        must(seen?.waits, `${op.what}: sent with none seen to cancel`)
        must(seen!.ends === it.p.ends, `${op.what}: sent with another recovery there than the one it was approved for`)
      }
      sent.add(it.p.id)
      it.sent = true
      onSigned?.(hash)
      // On record before it is broadcast.
      must(it.recorded, `${op.what}: sent and not recorded`)
      await pause()
      const ran = chain.nonce === it.p.nonce
      if (ran) {
        const nonce = chain.nonce + 1n
        move(op.what, it.p.action === 'cancel' ? { nonce, request: null } : it.p.action === 'remove' ? { nonce, guardians: [] } : { nonce, enabled: true, guardians: [FILE] })
        it.own++
        it.ran = true
        counted.sent[it.p.action]++
      }
      await pause()
      return { hash, receipt: { status: ran ? 'success' : 'reverted', logs: ran ? [{ address: SAFE, topics: [EXECUTION_SUCCESS, it.p.hash], data: pad('0x00', { size: 32 }) }] : [] } as unknown as TransactionReceipt }
    },
  })
  const sent = new Set<string>()
  type Inside = { prepared: Map<string, { prepareId: string; action: GuardianAction; module: Address; expires: number }>; read: (safe: Address, at?: Address) => Promise<GuardianRead>; signerOf: (a: GuardianAccount, owners: readonly Address[]) => Promise<unknown>; simulate: () => Promise<void>; checkProof: () => Promise<void>; wait: () => Promise<number> }
  const inside = relay as unknown as Inside
  inside.read = async (_, at) => {
    const op = running!
    await pause()
    const answer = node(op)
    op.reads.push({ right: !!answer?.right, after: op.signed, waits: !!answer?.state.request, nonce: answer?.state.nonce, ends: answer?.state.request?.executeAfter.toString() })
    const r: GuardianRead = answer ? await readOf(answer.state, at) : { kind: 'unread', error: 'HTTP 503' }
    // The answer takes its time, and the Safe can move meanwhile.
    await pause()
    return r
  }
  inside.signerOf = async (a, owners) => {
    const op = running!
    const signer = approvingSigner(a.webauthn, a.approver, owners, baseRegistry)
    const create = signer.kind === 'proxy' && !proxy ? signer : null
    await pause()
    return { signer, create }
  }
  inside.simulate = async () => {
    const op = running!
    await pause()
    const answer = node(op)
    if (!answer?.right) op.reads.push({ right: false, after: true, waits: false, simulated: true })
    if (!answer || answer.state.nonce !== op.send!.p.nonce) throw new BackupOwnerRefusal(400, 'GUARDIAN_SIMULATION_FAILED', 'your Safe would not accept this signature now')
  }
  inside.checkProof = pause
  inside.wait = async () => 604_800

  // What takes one of the held away, and who.
  const held = inside.prepared
  const drop = held.delete.bind(held)
  const displaced = new Set<string>()
  /** The ones of its kind that are held. All cancels here are of one module. */
  const kindOf = (action: GuardianAction) => [...held.values()].filter((x) => x.action === action && x.expires >= clock)
  held.delete = (id) => {
    const p = held.get(id)
    const op = running
    if (p && op && p.expires >= clock) {
      if (!op.send) {
        // Only for want of a place, and only the one that was asked for longest ago, the one coming in included.
        const others = kindOf(p.action).filter((x) => x.prepareId !== id)
        const asked = book.get(id)!.asked
        must(others.length >= GUARDIAN_MAX_OWN - 1, `${op.what}: ended another that is held, with places left`)
        must(asked < op.n && others.every((x) => asked < book.get(x.prepareId)!.asked), `${op.what}: ended one that was asked for later than another`)
        displaced.add(id)
        counted.full++
      } else {
        must(op.send.gate === 'yes', `${op.what}: spent with its gate ${op.send.gate}`)
        must(op.send.good && id === op.send.p.id, `${op.what}: spent ${id === op.send.p.id ? 'its approval with a signature that is not good' : 'another approval'}`)
        op.send.claimed = true
      }
    }
    return drop(id)
  }

  const webauthn = { x: first.x, y: first.y }
  const base = { accountKey: 'acct-1', safe: SAFE, webauthn }
  /** The passkeys a tab can approve with: the one of the creation, the same one named, and one whose proxy may have to be created. */
  const passkeys: { account: GuardianAccount; key: SoftwarePasskey }[] = [{ account: base, key: first }, { account: { ...base, approver: webauthn }, key: first }, { account: { ...base, approver: { x: second.x, y: second.y } }, key: second }]
  const tabs = Array.from({ length: 2 + below(2) }, () => one(passkeys))
  const book = new Map<string, Held>()
  /** The one that spent each. */
  const spent = new Map<string, Op>()
  const ops: Op[] = []
  const paused = () => ops.filter((o) => !o.ended)

  const begin = async (op: Op, ask: () => Promise<unknown>) => {
    ops.push(op)
    trace.push(`${op.what} starts`)
    await go(op, () => {
      ask()
        .then(
          (a) => (op.answer = a),
          (e) => (op.answer = e),
        )
        .finally(() => {
          op.ended = true
          op.idle()
        })
    })
    await after(op)
  }
  const resume = async (op: Op) => {
    await go(op, op.wake)
    await after(op)
  }
  /** What must hold each time one stops, and once it is over. */
  const after = async (op: Op) => {
    if (broken) throw broken
    if (op.send?.claimed && !spent.has(op.send.p.id)) spent.set(op.send.p.id, op)
    if (!op.ended) return
    const refused = op.answer instanceof BackupOwnerRefusal ? op.answer.code : null
    if (op.answer instanceof Error && !refused) must(false, `${op.what}: ${op.answer.stack}`)
    trace.push(`${op.what}: ${refused ?? 'ok'}`)
    if (refused) counted.refused[refused] = (counted.refused[refused] ?? 0) + 1
    if (!op.send) {
      if (refused !== 'GUARDIAN_BUSY') return
      const kind = kindOf(op.action!)
      must(kind.length === GUARDIAN_MAX_OWN && kind.every((x) => op.n < book.get(x.prepareId)!.asked), `${op.what}: refused for want of a place`)
      counted.late++
      return
    }
    const { p, good, claimed, paid } = op.send
    must(!claimed || paid, `${op.what}: spent its approval and paid for nothing`)
    if (!good) must(!paid && refused, `${op.what}: a signature that is not good went through`)
    if (p.action === 'cancel' && !refused) must(op.send.ran, `${op.what}: done, and it did not run`)
    // Told as done and not seen to run: the Safe has moved past what was signed, and no recovery was seen on the way there.
    if (p.action !== 'cancel' && !refused && !op.send.ran) {
      must((op.reads.findLast((r) => !r.simulated)?.nonce ?? 0n) > p.nonce, `${op.what}: done, by a block from before it`)
      must(op.send.sent || !op.reads.some((r) => r.waits), `${op.what}: done, with a recovery seen waiting`)
    }
    // Everything it was told was right and nothing moved but by itself: a good cancel is sent, whatever the others did.
    const mine = spent.get(p.id)
    const clean = p.action === 'cancel' && good && op.send.gate !== 'no' && op.reads.every((r) => r.right) && op.send.version >= 0 && version - op.send.own === op.send.version && clock <= book.get(p.id)!.expires && (!mine || mine === op) && !displaced.has(p.id)
    if (clean) must(op.send.sent && !refused, `${op.what}: a good cancel was not sent`)
  }
  let n = 0
  let last: Op | null = null
  const blank = (what: string, lies: number): Op => ({ n: ++n, slow: crowd && rand() < 0.15, what: `#${n} ${what}`, lies, wake: () => {}, idle: () => {}, ended: false, reads: [], signed: false })
  const prepare = async (action: GuardianAction, tab: (typeof tabs)[number], lies: number): Promise<Op> => {
    const op = { ...blank(`prepare ${action}`, lies), action }
    const ask = () => (action === 'setup' ? relay.prepareSetup(tab.account, { guardian: FILE, proof: { kind: 'recovery-file' } }) : action === 'remove' ? relay.prepareRemove(tab.account, { guardian: FILE }) : relay.prepareCancel(tab.account, rand() < 0.5 ? {} : { module: RECOVERY_MODULE }))
    await begin(op, async () => {
      const p = await ask()
      const was = book.get(p.prepareId)
      const now: Held = { id: p.prepareId, action, hash: p.safeTxHash, nonce: BigInt(p.tx.nonce), expires: Date.parse(p.expiresAt), asked: Math.max(op.n, was?.asked ?? 0), ...(p.executeAfter ? { ends: p.executeAfter } : {}) }
      must(!was || (action === 'cancel' && was.hash === now.hash && was.ends === now.ends), `${op.what}: the id of another`)
      must(now.expires === clock + (action === 'setup' ? GUARDIAN_SETUP_TTL_MS : GUARDIAN_PREPARE_TTL_MS), `${op.what}: another time`)
      book.set(p.prepareId, now)
      trace.push(`${op.what}: held at nonce ${now.nonce} as ${now.id.slice(0, 4)}`)
      return p
    })
    return op
  }
  const submit = async (p: Held, tab: (typeof tabs)[number], lies: number, good: boolean): Promise<Op> => {
    const op = blank(`send ${p.action} ${p.id.slice(0, 4)} of nonce ${p.nonce}${good ? '' : ' badly signed'}`, lies)
    // It is only a promise that this one is sent when it could be: the recovery it is for there, and the nonce that was signed.
    const could = chain.nonce === p.nonce && chain.request?.executeAfter.toString() === p.ends && !spent.has(p.id)
    op.send = { p, good, version: could ? version : -1, own: 0, gate: 'not asked', claimed: false, paid: false, sent: false, ran: false, recorded: false }
    // The operator's own gate and its record of what is sent: a yes counts only until the next wait.
    const yes = lies === 0 || rand() < 0.9
    const gate = () => {
      op.send!.gate = yes ? 'yes' : 'no'
      if (!yes) throw new BackupOwnerRefusal(409, 'GUARDIAN_BUSY', 'your account is being updated')
    }
    const bad = [() => sign(stranger, p.hash, p.id), () => sign(tab.key, pad('0x5a', { size: 32 }), p.id), () => ({ prepareId: p.id }) as OwnerSignature]
    const body = new Proxy(good ? sign(tab.key, p.hash, p.id) : one(bad)(), { get: (of, k) => (k !== 'prepareId' && (op.signed = true), Reflect.get(of, k)) })
    await begin(op, () => relay.submit(tab.account, p.action, body, () => (op.send!.recorded = true), gate))
    return op
  }

  const lies = one([0, 0.15, 0.4])
  /** Mostly what the Safe as it is lets somebody do. */
  const any = (): GuardianAction => (!crowd && rand() < 0.3 ? one(['setup', 'cancel', 'remove'] as const) : chain.request ? 'cancel' : chain.guardians.length ? 'remove' : 'setup')
  const luck = () => (crowd ? 0.8 : rand() < 0.4 ? 0 : lies)
  for (let i = (crowd ? 140 : 40) + below(80); i > 0; i--) {
    const dice = rand()
    const waiting = paused().filter((o) => !o.slow || rand() < 0.02)
    if (dice < (waiting.length > 3 ? 0.88 : 0.7) && waiting.length) await resume(one(waiting))
    else if (dice < 0.88) await prepare(any(), one(tabs), luck())
    else if (dice < 0.96 && book.size) {
      const all = [...book.values()]
      const now = all.filter((x) => x.nonce === chain.nonce)
      await submit(now.length && rand() < 0.7 ? now.at(-1)! : one(all), one(tabs), luck(), rand() < 0.8)
    } else if (dice < 0.985) {
      const what = below(4)
      if (what < 2 && !chain.request) recovery()
      else if (what === 2 && chain.request) move('the recovery ends', { request: null })
      else if (chain.nonce < 8n) move('another transaction of the Safe', { nonce: chain.nonce + 1n, ...(rand() < 0.5 ? { request: null } : {}) })
    } else {
      clock += one([1_000, 60_000, 120_000, GUARDIAN_PREPARE_TTL_MS + 1])
      trace.push(`  clock: ${(clock - T0) / 1000} s`)
    }
  }

  // Then the owner's own: a recovery waits, the cancel is asked for, and is sent with nodes that are right, with everybody else still
  // at it: what was on its way goes on, and more is asked for through nodes that are not.
  if (!chain.request) recovery()
  const mine = await prepare('cancel', one(tabs), 0)
  while (!mine.ended) await resume(mine)
  const p = [...book.values()].find((x) => x.id === (mine.answer as { prepareId?: string }).prepareId)!
  must(p, 'the cancel of a recovery that waits was refused')
  const others = async () => {
    if (rand() < 0.5) await prepare(any(), one(tabs), crowd ? luck() : 0.7)
    const waiting = paused().filter((o) => o !== last && !o.slow)
    if (waiting.length) await resume(one(waiting))
  }
  for (let i = below(crowd ? 80 : 6); i > 0; i--) await others()
  last = await submit(p, one(tabs), 0, true)
  while (!last.ended) {
    await others()
    if (!last.ended) await resume(last)
  }
  while (paused().length) await resume(one(paused()))
  counted.last[last.send!.ran ? 'sent' : displaced.has(p.id) ? 'displaced' : 'stopped']++
  counted.runs++
}

describe('what the guardian relay holds and sends, in any order (#613)', () => {
  const seeds = process.env.GUARDIAN_HELD_SEED ? [Number(process.env.GUARDIAN_HELD_SEED)] : Array.from({ length: Number(process.env.GUARDIAN_HELD_RUNS ?? 1_000) }, (_, i) => i + 1)
  test(`${seeds.length} runs: a good cancel is sent, nothing twice, nothing under a recovery, and a bad signature does nothing`, async () => {
    for (const seed of seeds) await run(seed)
    if (seeds.length === 1) return
    // The runs do get to what they are about.
    if (process.env.GUARDIAN_HELD_COUNTS) console.log(counted)
    expect(counted.last.sent).toBeGreaterThan(seeds.length * 0.8)
    for (const often of [counted.last.displaced, counted.full, counted.late]) expect(often).toBeGreaterThan(seeds.length / 200)
    for (const action of ['setup', 'cancel', 'remove'] as const) expect(counted.sent[action]).toBeGreaterThan(seeds.length / 20)
    for (const code of ['GUARDIAN_STALE', 'RECOVERY_PENDING', 'PREPARE_NOT_FOUND', 'PREPARE_EXPIRED', 'BAD_SIGNATURE', 'GUARDIAN_READ_UNAVAILABLE', 'GUARDIAN_SIMULATION_FAILED']) expect([code, (counted.refused[code] ?? 0) > seeds.length / 50]).toEqual([code, true])
  }, 60_000 + seeds.length * 60)
})
