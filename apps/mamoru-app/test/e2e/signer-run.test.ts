import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { Address } from '@mamoru/domain'
import { ApiRequestError, type SignerNetworks } from '../../src/web/api/client.ts'
import { buttonOf, linesOf, runEnd, runTitle } from '../../src/web/components/approval-steps.tsx'
import { EXPIRED, FOLLOW_PENDING, nextFor, OTHER_CHANGE, sameTx, type Given } from '../../src/web/lib/account-security.ts'
import { BASE, forgetRuns, KEEP_MS, knowNetworks, leaveRun, limits, openRun, press, resumeRun, runCopy, runKept, runKey, runOf, startAdd, startRemoval, subscribe, wait, type RunDeps } from '../../src/web/lib/signer-run.ts'

// otto/mamoru#675: a signer change under way is one per account and outside the panel. The panel of before asked the next network
// again each time it was opened, refused the approval of the first ask, and ended on its first buttons.

const HOME = '0x5a7e000000000000000000000000000000000001' as Address
const NEW = '0x5a7e000000000000000000000000000000000002' as Address
const WALLET = '0x5a7e00000000000000000000000000000000aaaa' as Address
const second = { credentialId: 'bmV3', x: '0x01', y: '0x02', owner: { address: NEW } }
const pending = { credentialId: 'bmV3', x: '0x01', y: '0x02', proxy: NEW } as const
const at = (ms: number) => new Date(Date.now() + ms).toISOString()
const prepared = (chainId: number) => ({ prepareId: `p${chainId}`, chainId, safeTxHash: `0x${chainId}`, expiresAt: at(300_000) })
/** The prepare on Base, with the same change on `row` to approve in a row (spec 024); by `can`, when it says who. */
const onBase = (row: readonly number[], can?: string[]) => ({ ...prepared(BASE), ...(row.length ? { next: row.map((c) => ({ chainId: c, network: 'x', prepared: { ...prepared(c), ...(can ? { credentialIds: can } : {}) } })) } : {}) })
const closed = () => new DOMException('closed', 'NotAllowedError')
const refused = (code: string, error = 'no') => new ApiRequestError(409, { error, code })
/** The Worker got no answer either. */
const unheard = () => new ApiRequestError(503, { error: 'Mamoru did not hear back in time.', code: 'BACKUP_PENDING', unsure: true })
/** `removes`: what is behind is a removal of it. */
const nets = (states: Record<number, string>, signer: SignerNetworks['signer'] = null, removes?: string): SignerNetworks => ({
  signer,
  owners: [...(signer?.onBase ? [signer.address] : []), HOME],
  networks: [143, 1].filter((c) => states[c]).map((chainId) => ({ chainId, state: states[chainId] as 'behind', ...(states[chainId] === 'in-sync' ? {} : removes ? { removes } : signer ? { adds: signer.address } : {}) })),
})
const tick = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0))
}

let account = 0
type Answers = Record<string, (signed: () => void) => unknown>
type Rest = (by: { credentialId: string }) => Promise<Given[]>
/**
 * An account whose networks are what its run began with (or `networks`). `now` changes what one call answers, `calls` is every call
 * in order (`reads`: the networks). A network that approved has the change. Every answer comes through `api`, as in the app.
 */
function world(now: Answers = {}, networks?: () => SignerNetworks | Promise<SignerNetworks>, row: number[] = [], can?: string[]) {
  const calls: string[] = []
  const kept: (typeof pending)[] = []
  const has = new Set<number>()
  const wanted: unknown[] = []
  /** What went with each approval on Base, and which passkey each one of a row was asked of. */
  const sentWith: number[][] = []
  const by: unknown[] = []
  let reads = 0
  let said = nets({ 143: 'in-sync', 1: 'in-sync' })
  const did = async <T>(name: string, value: T, signed: () => void = () => undefined): Promise<T> => {
    calls.push(name)
    const v = await now[name]?.(signed)
    if (v !== undefined) return v as T
    signed()
    return value
  }
  type Api = Record<string, (...a: unknown[]) => Promise<never>>
  const api = {
    challenge: () => did('challenge', { second, issued: {} }),
    prepare: (value: unknown, proved: () => void) => did('prepare', value, proved),
    record: () => did('record', NEW),
    ask: (c: number) => did(`ask ${c}`, has.has(c) ? { state: 'done' } : { state: 'sign', follow: { chainId: c, network: 'x', prepared: prepared(c) } }),
    backupOwner: (signed: () => void) => did('approve 8453', { state: 'done' }, signed),
    signerRemove: (signed: () => void) => did('approve 8453', { state: 'done' }, signed),
    backupOwnerFollowSubmit: async (c: number, signed: () => void) => {
      const v = await did(`approve ${c}`, { state: 'done' }, signed)
      has.add(c)
      return v
    },
    prepareRemoval: () => did('prepare removal', { kind: 'owner', owner: WALLET, prepared: onBase(row, can) }),
    signerNetworks: async () => (reads++, networks ? networks() : said),
    guardianStatus: () => did('owners', { state: 'deployed', owners: [NEW, HOME] }),
  }
  const lib = {
    EXPIRED,
    FOLLOW_PENDING,
    OTHER_CHANGE,
    expired: (t: string, n = Date.now()) => !(Date.parse(t) >= n),
    keptPasskey: () => second,
    pendingPasskeys: () => kept,
    createSecondPasskey: async (a: Api, _k: string, _h: Address, _b: boolean, made: (s: typeof second) => void) => {
      await did('create', null)
      made(second)
      return a.challenge!()
    },
    challengeAgain: (a: Api) => a.challenge!(),
    prepareSecondPasskeyAdd: (a: Api, _k: string, _h: Address, _c: unknown, proved: () => void) => a.prepare!({ kind: 'passkey', backup: NEW, prepared: onBase(row, can), second }, proved),
    prepareWalletAdd: async (a: Api, _k: string, _h: Address, _p: unknown, on: (w: string) => void) => {
      on('connected')
      await did('wallet', null)
      return a.prepare!({ kind: 'wallet', backup: WALLET, prepared: onBase(row, can) }, () => on('proved'))
    },
    approveAdd: async (a: Api, _k: string, _h: Address, _r: unknown, _c: unknown, _n: unknown, signed: () => void, rest: Rest) => (await now.prompt?.(signed), sentWith.push((await rest({ credentialId: 'Zmlyc3Q' })).map((g) => g.chainId)), a.backupOwner!(signed)),
    nextFor,
    sameTx,
    approveNext: (_h: Address, n: { chainId: number; prepared: { safeTxHash: string } }, want: unknown, who: unknown) => (wanted.push(want), by.push(who), did(`sign ${n.chainId}`, { chainId: n.chainId, safeTxHash: n.prepared.safeTxHash })),
    sendGiven: async (_a: Api, _k: string, f: { chainId: number }) => {
      const v = await did(`send ${f.chainId}`, { state: 'done' })
      has.add(f.chainId)
      return v
    },
    recordSecondPasskey: async (a: Api) => (await a.record!(), kept.pop(), NEW),
    followOn: (a: Api, _k: string, _h: Address, c: number, want: unknown) => (wanted.push(want), a.ask!(c)),
    approveFollow: (a: Api, _k: string, _h: Address, f: { chainId: number }, want: unknown, _c: unknown, _n: unknown, signed: () => void) => (wanted.push(want), a.backupOwnerFollowSubmit!(f.chainId, signed)),
  }
  const removal = {
    prepareOwnerRemoval: (a: Api) => a.prepareRemoval!(),
    approveRemoval: async (a: Api, _k: string, _h: Address, _r: unknown, _c: unknown, _n: unknown, _w: unknown, signed: () => void, rest: Rest) => (sentWith.push((await rest({ credentialId: 'Zmlyc3Q' })).map((g) => g.chainId)), a.signerRemove!(signed)),
  }
  const deps = { api, lib, removal, accountKey: `run-${++account}`, home: HOME, credential: 'Zmlyc3Q', beta: false, changed: () => undefined } as unknown as RunDeps
  const key = runKey(deps.accountKey, HOME)
  return {
    deps,
    key,
    calls,
    kept,
    wanted,
    sentWith,
    by,
    reads: () => reads,
    add: (how: Parameters<typeof startAdd>[1], n?: SignerNetworks) => (n && (said = n), startAdd(deps, how, n)),
    remove: (n: SignerNetworks) => ((said = n), startRemoval(deps, WALLET, 'wallet', n)),
    run: () => runOf(key)!,
    /** The last line, of the networks, is named only once it is its turn. */
    lines: () => {
      const all = linesOf(runOf(key)!, 'Zmlyc3Q').map((l) => `${l.id} ${l.state}`)
      expect(all.at(-1)).toMatch(/^networks /)
      return all.filter((l) => l !== 'networks next')
    },
    hint: () => linesOf(runOf(key)!, 'Zmlyc3Q').find((l) => l.state === 'waiting')?.hint,
    go: async () => (press(deps), await tick()),
    record: () => [...store].filter(([k]) => k.startsWith(`mamoru.signerRun.${deps.accountKey}.`)).map(([, v]) => JSON.parse(v) as Record<string, unknown>),
  }
}

const store = new Map<string, string>()
const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const waits = { ...wait }
const limit = { ...limits }
beforeEach(() => {
  store.clear()
  wait.every = 0
  Object.defineProperty(globalThis, 'localStorage', { value: { get length() { return store.size }, key: (i: number) => [...store.keys()][i] ?? null, getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }, configurable: true, writable: true })
})
afterEach(() => {
  Object.assign(wait, waits)
  Object.assign(limits, limit)
  if (real) Object.defineProperty(globalThis, 'localStorage', real)
  else delete (globalThis as Record<string, unknown>).localStorage
})

describe('a second passkey, line by line', () => {
  test('all the lines from the start, one tap each, one ask of each network, and the end names them', async () => {
    const w = world()
    w.add('passkey', nets({ 143: 'in-sync', 1: 'in-sync' }))
    expect(w.lines()).toEqual(['create now', 'confirm next', '8453 next', '143 next', '1 next'])
    // Nothing is asked before the first tap.
    expect(w.calls).toEqual([])
    const buttons: string[] = []
    while (w.run().at !== 'end') {
      buttons.push(buttonOf(w.run()))
      await w.go()
    }
    expect(buttons).toEqual(['Create passkey', 'Confirm passkey', ...Array(3).fill('Approve with passkey')])
    expect(w.calls).toEqual(['create', 'challenge', 'prepare', 'approve 8453', 'record', 'ask 143', 'approve 143', 'ask 1', 'approve 1'])
    expect(runEnd(w.run())).toBe('Passkey added on Base, Monad and Ethereum.')
    expect(store.size).toBe(0)
  })

  test('the panel closed and opened again in the middle: the same run, nothing asked twice, and the end is still there to read', async () => {
    let answer = () => undefined as void
    const w = world({ 'approve 8453': (signed) => (signed(), new Promise<void>((r) => (answer = r))) })
    w.add('passkey', nets({ 143: 'in-sync' }))
    await w.go()
    await w.go()
    press(w.deps)
    await tick()
    expect(w.lines().slice(2)).toEqual(['8453 given', '143 next', 'networks waiting'])
    const { id } = w.run()
    // Closed and opened: what the panel does then, with what the server says at that moment.
    leaveRun(w.key, 'panel')
    openRun(w.key)
    expect(resumeRun(w.deps, nets({ 143: 'behind' }, { address: NEW, kind: 'passkey', onBase: true }), pending)).toBe(false)
    press(w.deps)
    expect(w.run().id).toBe(id)
    answer()
    await tick()
    leaveRun(w.key, 'panel')
    openRun(w.key)
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    await w.go()
    expect(w.calls.filter((c) => /ask|approve/.test(c))).toEqual(['approve 8453', 'ask 143', 'approve 143'])
    expect(w.run().at).toBe('end')
    leaveRun(w.key, 'panel')
    expect(w.run()).toBeUndefined()
  })

  test('that it can be closed is said only while nothing more has to be approved', async () => {
    const hold: Record<string, () => void> = {}
    const slow = (id: string) => (signed: () => void) => (signed(), new Promise<void>((r) => (hold[id] = r)))
    let pendingAt143 = false
    const w = world({
      'approve 8453': slow('8453'),
      'approve 143': (signed) => slow('143')(signed).then(() => ({ state: 'pending' })),
      'ask 143': () => { if (pendingAt143) throw new Error(FOLLOW_PENDING) },
    })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    expect(w.hint()).toBe('Base is confirming it. Nothing to approve now.')
    hold['8453']!()
    await tick()
    await w.go()
    // Approved, but nobody said that Mamoru has it: closing the page now could lose it.
    expect(w.hint()).toBe('Monad is confirming it. Nothing to approve now.')
    wait.every = 5
    pendingAt143 = true
    hold['143']!()
    await tick()
    expect(w.hint()).toBe('Monad is confirming it. You can close this.')
    // It is true: closed there, it ends by itself with no tap.
    leaveRun(w.key, 'panel')
    pendingAt143 = false
    await new Promise((r) => setTimeout(r, 40))
    expect(w.run().at).toBe('end')
    // The other networks not read yet: one of them may ask for an approval, so nothing is promised.
    wait.every = 5
    const v = world({ 'approve 8453': (signed) => { signed(); throw refused('BACKUP_PENDING') }, owners: () => ({ state: 'deployed', owners: [HOME] }) }, () => Promise.reject(new Error('down')))
    v.add('passkey')
    for (let i = 0; i < 3; i++) await v.go()
    expect([v.run().taken, v.hint()]).toEqual([true, 'Base is confirming it. Nothing to approve now.'])
    // The same with the networks read: a new passkey still has to be saved after it.
    const u = world({ 'approve 8453': (signed) => { signed(); throw refused('BACKUP_PENDING') }, owners: () => ({ state: 'deployed', owners: [HOME] }) })
    u.add('passkey', nets({}))
    for (let i = 0; i < 3; i++) await u.go()
    expect([u.run().taken, u.hint()]).toEqual([true, 'Base is confirming it. Nothing to approve now.'])
    // A wallet has nothing to save: that one can be closed.
    const x = world({ 'approve 8453': (signed) => { signed(); throw refused('BACKUP_PENDING') }, owners: () => ({ state: 'deployed', owners: [HOME] }) })
    x.add(async () => ({}) as never, nets({}))
    for (let i = 0; i < 2; i++) await x.go()
    expect(x.hint()).toBe('Base is confirming it. You can close this.')
  })

  test('an approval that nobody said arrived: the line says that it is looked for, and never that it can be closed', async () => {
    const looks = 'Mamoru is checking whether it reached Monad.'
    const sign = { state: 'sign', follow: { chainId: 143, network: 'x', prepared: prepared(143) } }
    wait.times = 1
    // The Worker got no answer from the operator, or this page none from the Worker.
    for (const answer of [() => ({ state: 'pending', unsure: true }), () => { throw new TypeError('Load failed') }]) {
      let sent = 0
      let reply: (x: object | null) => void = () => {}
      const w = world({
        'approve 143': (signed) => (signed(), sent++ ? { state: 'pending' } : answer()),
        'ask 143': () => (sent ? new Promise((ok, no) => (reply = (x) => (x ? ok(x) : no(new Error(FOLLOW_PENDING))))) : sign),
      })
      /** What the Worker says to the next look; null: one was sent there and is not confirmed. */
      const says = async (x: object | null) => (reply(x), await tick())
      const now = () => [w.run().doing, w.hint(), !!w.run().taken]
      w.add('passkey', nets({ 143: 'in-sync' }))
      for (let i = 0; i < 4; i++) await w.go()
      expect(now()).toEqual(['network', looks, false])
      // Said to be sent there, which is not that it arrived.
      await says(null)
      expect(now()).toEqual(['network', looks, false])
      await says(null)
      expect([w.run().doing, w.run().error]).toEqual(['tap', runCopy.notYet('Monad')])
      await w.go()
      await says(null)
      expect(now()).toEqual(['network', looks, false])
      // It did not arrive: approved again, and this time the operator has it.
      await says(sign)
      expect(buttonOf(w.run())).toBe('Approve with passkey')
      await w.go()
      expect(now()).toEqual(['network', 'Monad is confirming it. You can close this.', true])
      await says(null)
      expect(now()).toEqual(['network', 'Monad is confirming it. You can close this.', true])
      await says({ state: 'done' })
      expect(w.run().at).toBe('end')
    }
    // The same on Base, for a wallet and with no other network.
    Object.assign(wait, { every: 5, times: 1000 })
    const x = world({ 'approve 8453': (signed) => { signed(); throw unheard() }, owners: () => ({ state: 'deployed', owners: [HOME] }) })
    x.add(async () => ({}) as never, nets({}))
    for (let i = 0; i < 2; i++) await x.go()
    expect([x.hint(), !!x.run().taken]).toEqual(['Mamoru is checking whether it reached Base.', false])
  })

  test('Base approved again before the networks were read: only the last read counts, whichever comes first', async () => {
    const old = nets({ 143: 'behind' })
    const now = nets({ 143: 'behind', 1: 'behind' })
    for (const first of ['old', 'now']) {
      const say: ((n: SignerNetworks) => void)[] = []
      let onBase = () => {}
      let times = 0
      const w = world(
        { 'approve 8453': (signed) => { signed(); if (!times++) throw new ApiRequestError(429, { error: 'wait', code: 'RATE_LIMITED' }); return new Promise((r) => (onBase = () => r({ state: 'done' }))) } },
        () => new Promise((r) => say.push(r)),
      )
      w.add('passkey', old)
      for (let i = 0; i < 4; i++) await w.go()
      expect(say).toHaveLength(2)
      if (first === 'old') {
        say[0]!(old)
        await tick()
        expect(w.run().fresh).toBe(false)
      }
      say[1]!(now)
      onBase()
      await tick()
      if (first === 'now') say[0]!(old)
      await tick()
      expect([first, w.lines().slice(2)]).toEqual([first, ['8453 done', '143 now', '1 next']])
    }
  })

  test('a prompt that was closed: the same line and button, and the next tap asks the same thing', async () => {
    let times = 0
    const w = world({ prepare: () => { if (!times++) throw closed() } })
    w.add('passkey', nets({}))
    await w.go()
    await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual(['confirm', runCopy.cancelled, 'Confirm passkey'])
    await w.go()
    expect([w.run().at, w.run().error]).toEqual([BASE, undefined])
    expect(w.calls).toEqual(['create', 'challenge', 'prepare', 'prepare'])
  })

  test('created, and its challenge did not come: the passkey is not created twice', async () => {
    let times = 0
    const w = world({ challenge: () => { if (!times++) throw new ApiRequestError(503, { error: 'Try again.', code: 'X' }) } })
    w.add('passkey', nets({}))
    await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual(['create', 'Try again.', 'Try again'])
    // It is kept with the panel closed too: there is a passkey to finish.
    leaveRun(w.key, 'panel')
    await w.go()
    expect(w.run().at).toBe('confirm')
    expect(w.calls).toEqual(['create', 'challenge', 'challenge'])
  })

  test('refused on a network: that line, its reason, and only that network is asked again', async () => {
    let times = 0
    const w = world({ 'approve 143': (signed) => { signed(); if (!times++) throw refused('BACKUP_NOT_NAMED', 'Nothing was sent.') } })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 4; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([143, 'Nothing was sent.', 'Try again'])
    await w.go()
    await w.go()
    expect(w.run().at).toBe('end')
    expect(w.calls.slice(4)).toEqual(['record', 'ask 143', 'approve 143', 'ask 143', 'approve 143'])
  })

  test('no answer from a network: it is waited for, and only what it says ends the wait', async () => {
    let asks = 0
    const w = world({
      'approve 143': (signed) => { signed(); throw new TypeError('Load failed') },
      'ask 143': () => { asks++; if (asks === 2) throw new Error(FOLLOW_PENDING); if (asks > 2) return { state: 'done' } },
    })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 4; i++) await w.go()
    await tick(20)
    expect(w.run().at).toBe('end')
    expect(w.calls.filter((c) => c === 'approve 143')).toHaveLength(1)
  })

  test('no answer from Base: its owners say whether it is there, and it is never approved twice', async () => {
    let reads = 0
    const w = world({
      'approve 8453': (signed) => { signed(); throw refused('BACKUP_PENDING') },
      owners: () => (++reads < 3 ? { state: 'deployed', owners: [HOME] } : undefined),
    })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await tick(20)
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    expect(w.calls.filter((c) => /approve|owners|record/.test(c))).toEqual(['approve 8453', 'owners', 'owners', 'owners', 'record'])
  })

  test('refused on Base: a new proof, not a new passkey; the same approval only when it was asked too often, as the operator has it then', async () => {
    for (const [e, button] of [[refused('PREPARE_NOT_FOUND'), 'Try again'], [new ApiRequestError(503, { error: 'busy', code: 'OPERATOR_UNAVAILABLE' }), 'Try again'], [new ApiRequestError(429, { error: 'wait', code: 'RATE_LIMITED' }), 'Approve with passkey']] as const) {
      let times = 0
      const w = world({ 'approve 8453': (signed) => { signed(); if (!times++) throw e } })
      w.add('passkey', nets({}))
      for (let i = 0; i < 3; i++) await w.go()
      expect([w.run().at, buttonOf(w.run())]).toEqual([BASE, button])
      // What was refused does not come back after a reload; the passkey does.
      expect(w.record().map((k) => [!!k.sent, !!k.prepared, !!k.second])).toEqual([[false, button !== 'Try again', true]])
      while (w.run().at !== 'end') await w.go()
      expect(w.calls.filter((c) => c === 'create')).toHaveLength(1)
    }
  })

  test('an approval that expired is asked for again by itself, and the line says so', async () => {
    let times = 0
    const w = world({ 'approve 143': () => { if (!times++) throw new Error(EXPIRED) } })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 4; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([143, runCopy.approveExpired, 'Approve with passkey'])
    await w.go()
    expect(w.run().at).toBe('end')
  })

  test('its details not saved: on the line of Base, and the other networks wait for it', async () => {
    let times = 0
    const w = world({ record: () => { if (!times++) throw new Error('down') }, 'ask 143': () => new Promise(() => undefined) })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([BASE, runCopy.notRecorded, 'Finish'])
    press(w.deps)
    expect(w.hint()).toBe('Mamoru is saving its details.')
    await tick()
    expect([w.run().at, w.hint()]).toEqual([143, 'Getting this approval ready.'])
  })

  test('networks not read at the first tap: asked before the line after Base, never taken as none', async () => {
    let reads = 0
    const w = world({}, () => (++reads < 4 ? Promise.reject(new Error('down')) : nets({ 143: 'behind' })))
    w.add('passkey')
    expect([w.lines(), w.run().unread]).toEqual([['create now', 'confirm next', '8453 next'], undefined])
    await tick()
    // Said only once they were asked for and not read.
    expect(w.run().unread).toBe(true)
    for (let i = 0; i < 3; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([BASE, runCopy.networksUnread, 'Check again'])
    await w.go()
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    // Read while it goes on: the lines are there before their turn.
    const v = world()
    v.add('passkey')
    knowNetworks(v.key, nets({ 1: 'in-sync' }))
    expect(v.lines()).toEqual(['create now', 'confirm next', '8453 next', '1 next'])
  })
})

test('a wallet: its own first lines, its address before the approval, and after a step that failed another one can be chosen', async () => {
  let times = 0
  let opened = 0
  let approvals = 0
  const w = world({
    wallet: () => { if (!times++) throw Object.assign(new Error('User rejected'), { code: 4001 }) },
    'approve 8453': (signed) => { signed(); if (!approvals++) throw refused('PREPARE_NOT_FOUND', 'Start again.') },
  })
  w.add(async () => (opened++, {} as never), nets({ 143: 'in-sync' }))
  expect(linesOf(w.run()).map((l) => l.text).slice(0, 2)).toEqual(['Connect your wallet', 'Confirm it in your wallet'])
  await w.go()
  expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual(['create', runCopy.walletCancelled, 'Connect wallet'])
  await w.go()
  expect(linesOf(w.run())[0]!.text).toBe('Connect your wallet 0x5a7e…aaaa')
  await w.go()
  // Refused on Base: the first line again, and it names no wallet.
  expect([w.run().at, w.run().error, linesOf(w.run())[0]!.text]).toEqual(['create', 'Start again.', 'Connect your wallet'])
  while (w.run().at !== 'end') await w.go()
  expect([opened, runEnd(w.run())]).toEqual([3, 'Wallet added on Base and Monad.'])
})

test('no wallet in the end: said on its line, and nothing is kept of it when the panel closed first', async () => {
  for (const closes of [false, true]) {
    let end = () => {}
    const w = world()
    openRun(w.key)
    w.add(() => new Promise((_, no) => (end = () => no(new Error('No wallet connected.')))), nets({ 143: 'in-sync' }))
    await w.go()
    if (closes) leaveRun(w.key, 'panel')
    expect(w.run().doing).toBe('prompt')
    end()
    await tick()
    const run = runOf(w.key)
    expect(closes ? run : [run?.at, run?.doing, run?.error]).toEqual(closes ? undefined : ['create', 'tap', 'No wallet connected.'])
  }
})

test('#636: refused because another network waits for the last signer: that one first, then the same passkey goes on', async () => {
  let times = 0
  const w = world({ prepare: () => { if (!times++) throw refused('BACKUP_FOLLOWERS_BEHIND', 'Finish adding your last signer on Ethereum first.') } }, () => nets({ 143: 'in-sync', 1: 'behind' }, { address: WALLET, kind: 'wallet', onBase: true }))
  w.add('passkey', nets({ 143: 'in-sync', 1: 'in-sync' }))
  await w.go()
  await w.go()
  expect(w.lines()).toEqual(['8453 done', '143 done', '1 now'])
  expect(w.run().error).toBe('Finish adding your last signer on Ethereum first.')
  await w.go()
  expect([w.lines()[1], w.run().kind]).toEqual(['confirm now', 'passkey'])
  while (w.run().at !== 'end') await w.go()
  expect(w.calls.filter((c) => c === 'create')).toHaveLength(1)
})

test('a removal: prepared at once, network by network; closed before its first approval it is left alone', async () => {
  const w = world()
  w.remove(nets({ 143: 'in-sync' }))
  await tick()
  expect(w.lines()).toEqual(['8453 now', '143 next'])
  leaveRun(w.key, 'signers')
  expect(w.run()).toBeUndefined()
  w.remove(nets({ 143: 'in-sync' }))
  await tick()
  await w.go()
  leaveRun(w.key, 'signers')
  expect(w.lines()).toEqual(['8453 done', '143 now'])
  await w.go()
  expect(runEnd(w.run())).toBe('Signer removed on Base and Monad.')
})

describe('after a reload, from what the server and the chains say', () => {
  const signer = { address: NEW, kind: 'passkey', onBase: true } as const
  const back = async (n: SignerNetworks, stranded: typeof pending | null = null, keptRun: object | null = null, unsaved = false, now: Answers = {}) => {
    const w = world({ 'ask 143': () => (n.networks[0]?.state === 'pending' ? new Promise(() => undefined) : undefined), ...now }, () => n)
    if (keptRun) store.set(`mamoru.signerRun.${w.deps.accountKey}.t1`, JSON.stringify({ op: 'add', kind: 'passkey', who: NEW, since: Date.now(), page: 'before', second: pending, ...keptRun }))
    if (unsaved) w.kept.push(pending)
    const any = resumeRun(w.deps, n, stranded)
    await tick()
    return { ...w, any }
  }

  test('nothing half way: nothing starts and nothing is asked', async () => {
    const w = await back(nets({ 143: 'in-sync' }, signer))
    expect([w.any, w.calls]).toEqual([false, []])
  })
  test('Monad waits for it: at that line, with nothing kept by this browser', async () => {
    const w = await back(nets({ 143: 'behind' }, signer))
    expect(w.lines()).toEqual(['create done', 'confirm done', '8453 done', '143 now'])
  })
  test('sent to Monad and not confirmed: waited for', async () => {
    const w = await back(nets({ 143: 'pending' }, signer))
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 given', 'networks waiting'])
  })
  test('a removal that Monad has not followed', async () => {
    const w = await back(nets({ 143: 'behind' }, null, WALLET))
    expect([w.run().op, w.run().who, w.lines().join()]).toEqual(['remove', WALLET, '8453 done,143 now'])
  })
  test('on Base and not saved: saved with no tap, then the next network', async () => {
    const w = await back(nets({ 143: 'behind' }, signer), pending)
    expect(w.calls).toEqual(['record', 'ask 143'])
  })
  test('Base had it between the two reads: its details are still saved before Monad is asked', async () => {
    // The owners, read first, did not have it (nothing stranded); the networks, read after, do.
    for (const state of ['behind', 'in-sync']) expect((await back(nets({ 143: state }, signer), null, { sent: true }, true)).calls[0]).toBe('record')
    // Not on Base yet: nothing is saved, it is waited for.
    expect((await back(nets({ 143: 'in-sync' }, { ...signer, onBase: false }), null, { sent: true }, true)).calls[0]).toBe('owners')
  })
  test('created and nothing more: at its confirmation; left for long, the buttons again', async () => {
    const w = await back(nets({ 143: 'in-sync' }), null, {})
    expect([w.run().at, w.calls]).toEqual(['confirm', ['challenge']])
    expect((await back(nets({ 143: 'in-sync' }), null, { since: Date.now() - KEEP_MS })).any).toBe(false)
  })
  test('prepared on Base and not approved: at that line with the same approval; expired, a new proof', async () => {
    const w = await back(nets({}), null, { prepared: prepared(BASE) })
    expect([w.run().at, buttonOf(w.run()), w.calls]).toEqual([BASE, 'Approve with passkey', []])
    expect((await back(nets({}), null, { prepared: { ...prepared(BASE), expiresAt: at(-1) } })).run().at).toBe('confirm')
  })
  test('approved for Base and not there yet: waited for, never approved again', async () => {
    const w = await back(nets({}, { ...signer, onBase: false }), null, { sent: true })
    await tick(20)
    expect(w.calls).toEqual(['owners', 'record'])
    expect(w.run().at).toBe('end')
  })

  test('each network by itself, not by its place in the list: one that was not read, or that differs, is not done', async () => {
    const w = await back(nets({ 143: 'unread', 1: 'behind' }, signer), null, null, false, { 'ask 143': () => { throw new ApiRequestError(503, { error: 'Could not read Monad.', code: 'X' }) } })
    expect([w.lines().slice(2), w.run().error]).toEqual([['8453 done', '143 now', '1 next'], 'Could not read Monad.'])
    const v = await back(nets({ 143: 'behind', 1: 'in-sync' }, signer))
    expect(v.lines().slice(2)).toEqual(['8453 done', '143 now', '1 done'])
    await v.go()
    // Ethereum had said so already: it is not asked.
    expect([v.run().at, v.calls]).toEqual(['end', ['ask 143', 'approve 143']])
    const u = await back(nets({ 143: 'diverged', 1: 'behind' }, signer), null, null, false, { 'ask 143': () => { throw refused('BACKUP_FOLLOWER_DIVERGED', 'Other signers there.') } })
    expect([u.lines().slice(2), u.run().error]).toEqual([['8453 done', '143 now', '1 next'], 'Other signers there.'])
  })

  test('a removal approved for Base before the reload: its end is said once, and nothing of it is kept', async () => {
    const w = await back(nets({ 143: 'in-sync' }), null, { op: 'remove', kind: 'wallet', who: WALLET, sent: true, second: undefined }, false, { 'ask 143': () => ({ state: 'done' }) })
    await tick(20)
    expect([w.run().op, w.run().at, w.record()]).toEqual(['remove', 'end', []])
    leaveRun(w.key, 'signers')
    expect([resumeRun(w.deps, nets({ 143: 'in-sync' }), null), runKept(w.deps.accountKey)]).toEqual([false, false])
  })

  test('refused after a reload: the approval that was kept does not come back', async () => {
    const w = await back(nets({}), null, { prepared: prepared(BASE), kind: 'wallet', who: WALLET, second: undefined }, false, { 'approve 8453': (signed) => { signed(); throw refused('BACKUP_NOT_NAMED', 'Start again.') } })
    await w.go()
    expect([w.run().error, buttonOf(w.run()), w.record()]).toEqual(['Start again.', 'Start again', []])
    await w.go()
    expect([!w.run(), resumeRun(w.deps, nets({}), null)]).toEqual([true, false])
  })

  test('what is past its time, or cannot be read, is deleted; another account is not touched', async () => {
    const w = world()
    const old = { op: 'add', kind: 'wallet', who: WALLET, since: Date.now() - KEEP_MS, page: 'before' }
    store.set(`mamoru.signerRun.${w.deps.accountKey}.a`, JSON.stringify(old))
    store.set(`mamoru.signerRun.${w.deps.accountKey}.b`, 'not json')
    store.set('mamoru.signerRun.other.c', JSON.stringify({ ...old, since: Date.now() }))
    expect([runKept(w.deps.accountKey), [...store.keys()]]).toEqual([false, ['mamoru.signerRun.other.c']])
  })
})

describe('only the change on the screen is approved', () => {
  test('another tab removed a signer meanwhile: this add ends, and the removal is shown under its own name before any approval', async () => {
    const w = world({ 'ask 143': () => { if (runOf(w.key)?.op === 'add') throw new Error(OTHER_CHANGE) } }, () => nets({ 143: 'behind-remove' }, null, WALLET))
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await tick(20)
    expect([runTitle(w.run()), w.lines(), w.run().error]).toEqual(['Remove 0x5a7e…aaaa', ['8453 done', '143 now'], OTHER_CHANGE])
    expect([w.calls.filter((c) => c === 'approve 143'), w.record()]).toEqual([[], []])
    await w.go()
    // Every ask and approval says whose change it is.
    expect([w.wanted[0], w.wanted.at(-1)]).toEqual([{ op: 'add', owner: NEW }, { op: 'remove', owner: WALLET }])
    expect(w.run().at).toBe('end')
  })

  test('another change, and the networks cannot be read: this one stays with its button, and goes on from there', async () => {
    let down = false
    const w = world(
      { 'ask 143': () => { if (runOf(w.key)?.op === 'add') { down = !w.run().error && w.calls.filter((c) => c === 'ask 143').length <= 2; throw new Error(OTHER_CHANGE) } } },
      () => (down ? Promise.reject(new Error('down')) : nets({ 143: 'behind-remove' }, null, WALLET)),
    )
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await tick(20)
    expect([w.run().op, w.run().at, w.run().error, buttonOf(w.run())]).toEqual(['add', 143, runCopy.networksUnread, 'Try again'])
    // Its record too: a reload finds it.
    expect(w.record()).toHaveLength(1)
    await w.go()
    await tick(20)
    expect([runTitle(w.run()), w.lines(), w.run().error]).toEqual(['Remove 0x5a7e…aaaa', ['8453 done', '143 now'], OTHER_CHANGE])
  })

  test('an account that never says the same is not asked round and round', async () => {
    const w = world({ 'ask 143': () => { throw new Error(OTHER_CHANGE) } }, () => nets({ 143: 'behind-remove' }, null, WALLET))
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await tick(60)
    const asks = w.calls.length
    expect([w.run().doing, w.run().error]).toEqual(['tap', runCopy.networksUnread])
    await tick(60)
    expect(w.calls).toHaveLength(asks)
  })

  test('no change begins while another is not finished, and neither takes the place of the other', async () => {
    const w = world()
    expect(w.add('passkey', nets({ 143: 'in-sync' }))).toBe(true)
    for (let i = 0; i < 3; i++) await w.go()
    const before = w.run()
    expect([startRemoval(w.deps, WALLET, 'wallet', nets({})), startAdd(w.deps, 'passkey', nets({}))]).toEqual([false, false])
    expect(w.run()).toBe(before)
    // The list of signers closes: the add is not its own.
    leaveRun(w.key, 'signers')
    expect(w.run()).toBe(before)
    const v = world()
    v.remove(nets({ 143: 'in-sync' }))
    await tick()
    expect([startAdd(v.deps, 'passkey', nets({})), v.run().op]).toEqual([false, 'remove'])
    await v.go()
    // The Security panel closes: the removal goes on.
    leaveRun(v.key, 'panel')
    expect(v.run().op).toBe('remove')
  })

  test('a removal that waits for an earlier change: closed, only the earlier one goes on', async () => {
    let times = 0
    const w = world({ 'prepare removal': () => { if (!times++) throw refused('BACKUP_FOLLOWERS_BEHIND', 'Finish first.') } }, () => nets({ 143: 'behind' }, { address: NEW, kind: 'passkey', onBase: true }))
    w.remove(nets({ 143: 'in-sync' }))
    await tick()
    expect([w.run().op, w.run().then?.op, w.run().error]).toEqual(['add', 'remove', 'Finish first.'])
    leaveRun(w.key, 'signers')
    expect([w.run().op, w.run().then]).toEqual(['add', undefined])
    await w.go()
    expect([w.run().at, w.calls.includes('approve 8453')]).toEqual(['end', false])
  })
})

describe('done when every network said so', () => {
  test('a Safe made after the list was read: it is one more line while Base confirms, and the end waits for it', async () => {
    const w = world({}, () => nets({ 143: 'behind', 1: 'behind' }))
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 2; i++) await w.go()
    expect(w.lines().at(-1)).toBe('143 next')
    for (let i = 0; i < 2; i++) await w.go()
    expect([w.lines().slice(2), w.run().at]).toEqual([['8453 done', '143 done', '1 now'], 1])
    await w.go()
    expect(runEnd(w.run())).toBe('Passkey added on Base, Monad and Ethereum.')
    // One read beside the wait of Base, and none after it.
    expect(w.reads()).toBe(1)
  })
  test('one that has no Safe there leaves the list, and is not named at the end', async () => {
    const w = world({ 'ask 1': () => ({ state: 'none' }) })
    w.add('passkey', nets({ 143: 'in-sync', 1: 'in-sync' }))
    while (w.run().at !== 'end') await w.go()
    expect(runEnd(w.run())).toBe('Passkey added on Base and Monad.')
  })
  test('the list not read again after Base: no end, and it is asked by hand', async () => {
    let down = false
    const w = world({ 'approve 8453': () => void (down = true) }, () => (down ? Promise.reject(new Error('down')) : nets({})))
    w.add('passkey', nets({}))
    for (let i = 0; i < 3; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([BASE, runCopy.networksUnread, 'Check again'])
    down = false
    await w.go()
    expect(w.run().at).toBe('end')
  })
})

describe('no dead end', () => {
  const never = () => new Promise(() => undefined)
  const later = (ms: number) => new Promise((r) => setTimeout(r, ms))

  test('an answer that never comes: the line says so and can be tried again; the prompt of the device has no limit', async () => {
    Object.assign(limits, { read: 5, send: 5 })
    let hangs = true
    let answer = () => undefined as void
    const w = world({ prepare: () => (hangs ? never() : undefined), prompt: () => new Promise<void>((r) => (answer = r)) })
    w.add('passkey', nets({}))
    await w.go()
    await w.go()
    await later(20)
    expect([w.run().doing, w.run().error]).toEqual(['tap', runCopy.noAnswer])
    hangs = false
    await w.go()
    if (w.run().at !== BASE) await w.go()
    await w.go()
    await later(30)
    expect([w.run().at, w.run().doing]).toEqual([BASE, 'prompt'])
    answer()
    await tick()
    expect(w.run().at).toBe('end')
  })

  test('an approval whose answer never comes: the chain says what became of it, and it is not approved again', async () => {
    Object.assign(limits, { read: 50, send: 5 })
    const hang = (signed: () => void) => (signed(), never())
    const w = world({ 'approve 8453': hang, 'approve 143': hang, 'ask 143': (() => { let n = 0; return () => (++n > 1 ? { state: 'done' } : undefined) })() })
    w.add('passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await later(20)
    await tick()
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    await w.go()
    await later(20)
    await tick()
    expect([w.run().at, w.calls.filter((c) => c.startsWith('approve'))]).toEqual(['end', ['approve 8453', 'approve 143']])
  })

  test('the new passkey is kept before its challenge is asked: a reload in between goes on with it', async () => {
    const w = world({ challenge: never })
    w.add('passkey', nets({}))
    await w.go()
    expect(w.record()).toMatchObject([{ op: 'add', who: NEW, second: pending }])
    const v = world()
    store.set(`mamoru.signerRun.${v.deps.accountKey}.t1`, JSON.stringify(w.record()[0]))
    resumeRun(v.deps, nets({}), null)
    await tick()
    expect([v.run().at, v.calls]).toEqual(['confirm', ['challenge']])
  })

  test('a browser that keeps nothing: the passkey is still saved, and the add does not end without it', async () => {
    const off = () => { throw new Error('storage off') }
    Object.defineProperty(globalThis, 'localStorage', { value: { get length() { return off() }, key: off, getItem: off, setItem: off, removeItem: off }, configurable: true, writable: true })
    let down = true
    const w = world({ record: () => { if (down) throw new Error('down') } })
    w.deps.lib.pendingPasskeys = () => []
    w.add('passkey', nets({}))
    for (let i = 0; i < 4; i++) await w.go()
    expect([w.run().at, buttonOf(w.run())]).toEqual([BASE, 'Finish'])
    down = false
    await w.go()
    expect([w.run().at, w.calls.filter((c) => c === 'record').length]).toEqual(['end', 3])
  })

  test('signed out: the wait stops at once, and log out leaves nothing of any account', async () => {
    const w = world({ 'approve 8453': (signed) => { signed(); throw refused('BACKUP_PENDING') }, owners: () => { throw new ApiRequestError(401, { error: 'Sign in again.', code: 'NO_SESSION' }) } })
    w.add('passkey', nets({}))
    for (let i = 0; i < 3; i++) await w.go()
    await tick(20)
    expect([w.run().doing, w.run().error, w.calls.filter((c) => c === 'owners')]).toEqual(['tap', 'Sign in again.', ['owners']])
    expect(w.record()).toHaveLength(1)
    store.set('mamoru.other', '1')
    forgetRuns()
    expect([!w.run(), [...store.keys()]]).toEqual([true, ['mamoru.other']])
  })

  test('two tabs: the one that did not send it does not delete the record of the one that did', async () => {
    const w = world({ 'approve 8453': (signed) => { signed(); throw refused('PREPARE_NOT_FOUND') } })
    w.add('passkey', nets({}))
    for (let i = 0; i < 2; i++) await w.go()
    const [name, mine] = [...store][0]!
    store.set(name, JSON.stringify({ ...JSON.parse(mine), page: 'another tab', sent: true }))
    await w.go()
    expect(w.record()).toMatchObject([{ page: 'another tab', sent: true }])
  })
})

// Spec 024 (otto/mamoru#676): Base's approval is signed and not sent until the others are signed too; then one wait for all of them.
describe('#676: every network approved in a row', () => {
  const signer = { address: NEW, kind: 'passkey', onBase: true } as const
  const ready = nets({ 143: 'in-sync', 1: 'in-sync' })
  /** What the networks answer, look by look; the last one stays. */
  const looks = (...states: Record<number, string>[]) => () => nets(states.length > 1 ? states.shift()! : states[0]!, signer)
  const said = (w: ReturnType<typeof world>) => w.calls.filter((c) => /sign|approve|send|ask/.test(c))
  /** Up to the approval on Base, given. */
  const toBase = async (w: ReturnType<typeof world>, n = ready) => {
    w.add('passkey', n)
    for (let i = 0; i < 3; i++) await w.go()
  }

  /** Every list that was on screen, each one once. */
  const seen = (w: ReturnType<typeof world>) => {
    const all: string[] = []
    const stop = subscribe(() => {
      const run = runOf(w.key)
      const now = run && linesOf(run, 'Zmlyc3Q').slice(run.short ? 0 : 2).map((l) => `${l.id} ${l.state}`).join(', ')
      if (now && all.at(-1) !== now) all.push(now)
    })
    return { all, stop }
  }

  test('an approval that was given keeps its tick, and the wait has the last line, there from the start', async () => {
    // Given with the one on Base; one by one, the Worker with nothing to go on with; and a removal.
    const row = world({ 'approve 8453': (signed) => (signed(), { state: 'done', next: [143] }) }, looks({ 143: 'behind' }, { 143: 'pending' }, { 143: 'in-sync' }), [143])
    row.add('passkey', nets({ 143: 'in-sync' }))
    const a = seen(row)
    for (let i = 0; i < 4; i++) await row.go()
    await tick(20)
    a.stop()
    expect(a.all).toEqual([
      '8453 next, 143 next, networks next',
      '8453 now, 143 next, networks next',
      '8453 given, 143 now, networks next',
      '8453 given, 143 given, networks waiting',
      '8453 done, 143 given, networks waiting',
      '8453 done, 143 done, networks waiting',
      '8453 done, 143 done, networks done',
    ])
    const one = world({}, () => nets({ 143: 'behind' }, signer))
    one.remove(nets({ 143: 'in-sync' }))
    const b = seen(one)
    for (let i = 0; i < 3; i++) await one.go()
    await tick(20)
    b.stop()
    expect(b.all.filter((l) => /8453 (now|waiting|next)/.test(l) && b.all.indexOf(l) > b.all.findIndex((x) => /8453 (given|done)/.test(x)))).toEqual([])
    expect([b.all.includes('8453 given, 143 next, networks waiting'), b.all.includes('8453 done, 143 waiting, networks next'), b.all.includes('8453 done, 143 given, networks waiting'), b.all.at(-1)]).toEqual([true, true, true, '8453 done, 143 done, networks done'])
  })

  test('its network needs another approval: that line is of now again, with the reason; one that only did not confirm yet stays given', async () => {
    let refuse = true
    const w = world({ 'approve 143': (signed) => { signed(); if (refuse) throw refused('X', 'Monad did not take it.') } }, () => nets({ 143: 'behind' }, signer))
    w.remove(nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await tick()
    expect([w.lines(), w.run().error]).toEqual([['8453 done', '143 now'], 'Monad did not take it.'])
    // Asked again, not taken for the one that was refused.
    refuse = false
    const v = seen(w)
    await w.go()
    v.stop()
    expect(v.all.every((l) => !l.includes('143 given'))).toBe(true)

    let there = false
    Object.assign(wait, { times: 1 })
    const u = world({ 'approve 143': (signed) => (signed(), { state: 'pending' }), 'ask 143': () => { if (there) return { state: 'done' }; if (u.calls.includes('approve 143')) throw new Error(FOLLOW_PENDING) } }, () => nets({ 143: 'behind' }, signer))
    u.remove(nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await u.go()
    await tick(20)
    expect([u.lines(), u.run().error, buttonOf(u.run())]).toEqual([['8453 done', '143 given', 'networks now'], runCopy.notYet('Monad'), 'Try again'])
    there = true
    const t = seen(u)
    await u.go()
    await tick(20)
    t.stop()
    expect([t.all.every((l) => !/143 (now|waiting|next)/.test(l)), u.run().at]).toEqual([true, 'end'])

    // The same, and at the next look it did not arrive: approved again, and why.
    let arrives = true
    const y = world({ 'approve 143': (signed) => (signed(), { state: 'pending' }), 'ask 143': () => { if (arrives && y.calls.includes('approve 143')) throw new Error(FOLLOW_PENDING); if (!arrives) return { state: 'sign', follow: { chainId: 143, network: 'x', prepared: prepared(143) } } } }, () => nets({ 143: 'behind' }, signer))
    y.remove(nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await y.go()
    await tick(20)
    expect([y.lines(), y.run().error]).toEqual([['8453 done', '143 given', 'networks now'], runCopy.notYet('Monad')])
    arrives = false
    await y.go()
    expect([y.lines(), y.run().error, buttonOf(y.run())]).toEqual([['8453 done', '143 now'], runCopy.notThere('Monad'), 'Approve with passkey'])

    // Out, and that network says that it did not arrive: approved again.
    const x = world({ 'approve 143': (signed) => (signed(), { state: 'pending' }) }, () => nets({ 143: 'behind' }, signer))
    x.remove(nets({ 143: 'in-sync' }))
    const later = { sign: false }
    x.deps.lib = { ...x.deps.lib, followOn: ((of) => async (...a: Parameters<typeof of>) => (later.sign ? { state: 'sign', follow: { chainId: 143, network: 'x', prepared: prepared(143) } } as never : of(...a)))(x.deps.lib.followOn) }
    for (let i = 0; i < 2; i++) await x.go()
    later.sign = true
    await x.go()
    await tick(20)
    expect([x.lines(), x.run().error, buttonOf(x.run())]).toEqual([['8453 done', '143 now'], runCopy.notThere('Monad'), 'Approve with passkey'])
  })

  test('Base refused it because another network waits for an earlier change: it is not shown as given while that is looked for', async () => {
    let reads = 0
    const w = world({ 'approve 8453': (signed) => { signed(); throw refused('BACKUP_FOLLOWERS_BEHIND', 'Finish first.') } }, () => (reads++ ? new Promise<SignerNetworks>(() => {}) : nets({ 143: 'in-sync' })))
    w.remove(nets({ 143: 'in-sync' }))
    for (let i = 0; i < 2; i++) await w.go()
    expect([w.lines(), w.run().out]).toEqual([['8453 waiting', '143 next'], false])
  })

  test('the page reloaded with one that was sent there: it is given from the first moment', async () => {
    const w = world({ 'ask 143': () => { throw new Error(FOLLOW_PENDING) } }, () => nets({ 143: 'pending' }, signer))
    Object.assign(wait, { every: 10 })
    const s = seen(w)
    expect(resumeRun(w.deps, nets({ 143: 'pending' }, signer), null)).toBe(true)
    await tick()
    s.stop()
    expect(s.all.filter((l) => !l.includes('143 given'))).toEqual([])
  })

  test('one tap for each network with no wait between them, everything sent once, and the Worker does the rest', async () => {
    let landed = () => {}
    // Read while Base confirms, then what the Worker does with what it was given.
    const w = world({ 'approve 8453': (signed) => (signed(), new Promise((r) => (landed = () => r({ state: 'done', next: [143, 1] })))) }, looks({ 143: 'behind', 1: 'behind' }, { 143: 'behind', 1: 'behind' }, { 143: 'pending', 1: 'behind' }, { 143: 'in-sync', 1: 'pending' }, { 143: 'in-sync', 1: 'in-sync' }), [143, 1])
    await toBase(w)
    // Signed on Base and nothing sent: the next line is ready to be approved at once.
    expect([w.lines().slice(2), buttonOf(w.run()), said(w)]).toEqual([['8453 given', '143 now', '1 next'], 'Approve with passkey', []])
    await w.go()
    expect([w.lines().slice(2), said(w)]).toEqual([['8453 given', '143 given', '1 now'], ['sign 143']])
    await w.go()
    expect([w.lines().slice(2), w.hint()]).toEqual([['8453 given', '143 given', '1 given', 'networks waiting'], 'Base first, then Monad and Ethereum. Nothing else to approve.'])
    expect([w.sentWith, w.by, w.wanted]).toEqual([[[143, 1]], ['Zmlyc3Q', 'Zmlyc3Q'], Array(2).fill({ op: 'add', owner: NEW })])
    wait.every = 30
    landed()
    await tick()
    // Never that Monad has it, nor that this can be closed: nobody said so.
    expect([w.lines().slice(2), w.hint()]).toEqual([['8453 done', '143 given', '1 given', 'networks waiting'], 'Mamoru is sending it to Monad. Nothing to approve now.'])
    await new Promise((r) => setTimeout(r, 250))
    expect([w.run().at, runEnd(w.run()), store.size]).toEqual(['end', 'Passkey added on Base, Monad and Ethereum.', 0])
    // No network was asked to prepare anything, and nothing more was signed or sent.
    expect(said(w)).toEqual(['sign 143', 'sign 1', 'approve 8453'])
  })

  test('a removal goes the same way', async () => {
    const w = world({ 'approve 8453': (signed) => (signed(), { state: 'done', next: [143] }) }, () => nets({ 143: 'in-sync' }), [143])
    w.remove(nets({ 143: 'in-sync' }))
    await tick()
    await w.go()
    expect([w.lines(), said(w)]).toEqual([['8453 given', '143 now'], []])
    // Closed there: nothing was sent, so nothing of it is kept.
    leaveRun(w.key, 'signers')
    expect([!w.run(), w.record()]).toEqual([true, []])
    w.remove(nets({ 143: 'in-sync' }))
    await tick()
    for (let i = 0; i < 2; i++) await w.go()
    await tick()
    expect([runEnd(w.run()), w.sentWith, w.wanted.at(-1)]).toEqual(['Signer removed on Base and Monad.', [[143]], { op: 'remove', owner: WALLET }])
  })

  test('the prompt of the second one closed: the same line, nothing sent, and the next tap goes on', async () => {
    let times = 0
    const w = world({ 'sign 143': () => { if (!times++) throw closed() } }, undefined, [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run()), w.sentWith]).toEqual([143, runCopy.notSent, 'Approve with passkey', []])
    // Closed and opened in between: the same line.
    leaveRun(w.key, 'panel')
    openRun(w.key)
    await w.go()
    expect(w.sentWith).toEqual([[143]])
  })

  test('they expired in between: from Base again, and what was signed before is not used', async () => {
    let times = 0
    const w = world({ 'sign 1': () => { if (!times++) throw new Error(EXPIRED) } }, undefined, [143, 1])
    await toBase(w)
    await w.go()
    await w.go()
    expect([w.run().at, w.run().error, w.run().given, w.sentWith]).toEqual(['confirm', runCopy.confirmExpired, [], []])
    for (let i = 0; i < 4; i++) await w.go()
    expect([w.sentWith, w.calls.filter((c) => c === 'approve 8453').length]).toEqual([[[143, 1]], 1])
  })

  test('a wallet that expired in between: from its connection again, with no line done that is not', async () => {
    let times = 0
    const w = world({ 'sign 143': () => { if (!times++) throw new Error(EXPIRED) } }, undefined, [143])
    w.add((async () => ({})) as never, nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    expect([w.run().at, w.run().error, w.run().given, w.sentWith, w.lines().filter((l) => /done|given/.test(l))]).toEqual(['create', runCopy.confirmExpired, [], [], []])
  })

  test('a removal that expired in between: from Base again, on its line, and what was signed before is not used', async () => {
    let times = 0
    const w = world({ 'sign 1': () => { if (!times++) throw new Error(EXPIRED) } }, () => nets({}), [143, 1])
    w.remove(nets({}))
    await tick()
    for (let i = 0; i < 3; i++) await w.go()
    await tick()
    expect([w.run().at, w.run().doing, w.run().error, w.run().given, w.sentWith]).toEqual([BASE, 'tap', runCopy.approveExpired, [], []])
    expect(w.lines()).toEqual(['8453 now', '143 next', '1 next'])
    for (let i = 0; i < 3; i++) await w.go()
    expect(w.sentWith).toEqual([[143, 1]])
  })

  test('a network that needs another passkey than the one that approved on Base is asked for after it, as before', async () => {
    const w = world({}, undefined, [143], ['b3RoZXI'])
    await toBase(w, nets({ 143: 'in-sync' }))
    expect([w.lines().slice(2), w.sentWith, said(w)]).toEqual([['8453 done', '143 now'], [[]], ['approve 8453', 'ask 143']])
  })

  test('its lines are there before the first approval, with the networks not read yet', async () => {
    const w = world({ 'approve 8453': (signed) => (signed(), new Promise(() => {})) }, () => Promise.reject(new Error('down')), [143])
    w.add('passkey')
    for (let i = 0; i < 2; i++) await w.go()
    expect(w.lines().slice(2)).toEqual(['8453 now', '143 next'])
    // Another one may still turn up: it is not said that nothing else will be asked.
    for (let i = 0; i < 2; i++) await w.go()
    expect([w.lines().slice(2), w.hint()]).toEqual([['8453 given', '143 given', 'networks waiting'], 'Base is confirming it. Nothing to approve now.'])
  })

  test('refused on Base: nothing that was given with it is kept or used', async () => {
    const w = world({ 'approve 8453': (signed) => { signed(); throw refused('PREPARE_NOT_FOUND') } }, undefined, [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    expect([w.run().at, w.run().given, w.record().map((k) => k.next)]).toEqual([BASE, [], [undefined]])
  })

  test('no answer from Base (the phone slept): the change is found there, and what the Worker did not send goes from here, with no prompt', async () => {
    wait.handed = 0
    let there = () => {}
    const w = world({ 'approve 8453': (signed) => { signed(); throw new TypeError('Load failed') }, owners: () => new Promise((r) => (there = () => r(undefined))) }, looks({ 143: 'behind', 1: 'behind' }), [143, 1])
    await toBase(w)
    await w.go()
    await w.go()
    expect(w.record().map((k) => (k.next as Given[] | undefined)?.map((g) => g.chainId))).toEqual([[143, 1]])
    there()
    await tick(30)
    expect([w.run().at, said(w)]).toEqual(['end', ['sign 143', 'sign 1', 'approve 8453', 'ask 143', 'send 143', 'ask 1', 'send 1']])
    expect(store.size).toBe(0)
  })

  test('the page reloaded after the approvals: what is left goes from the copy, and each one leaves it once its network has it', async () => {
    let hold = () => {}
    const w = world({ 'ask 1': () => new Promise((r) => (hold = () => r(undefined))) }, () => nets({ 143: 'behind', 1: 'behind' }, signer))
    const next = [143, 1].map((c) => ({ chainId: c, safeTxHash: `0x${c}` }))
    const key = `mamoru.signerRun.${w.deps.accountKey}.t1`
    store.set(key, JSON.stringify({ op: 'add', kind: 'passkey', who: NEW, since: Date.now(), page: 'before', sent: true, next }))
    expect(resumeRun(w.deps, nets({ 143: 'behind', 1: 'behind' }, signer), null)).toBe(true)
    await tick()
    expect([said(w), w.lines().slice(2)]).toEqual([['ask 143', 'send 143', 'ask 1'], ['8453 done', '143 done', '1 given', 'networks waiting']])
    expect((JSON.parse(store.get(key)!) as { next: Given[] }).next.map((g) => g.chainId)).toEqual([1])
    hold()
    await tick()
    expect([w.run().at, said(w).at(-1), store.size]).toEqual(['end', 'send 1', 0])
  })

  test('that Safe moved in between: the copy is not sent, and the new approval is asked for with its reason', async () => {
    wait.handed = 0
    const w = world({ 'ask 143': () => ({ state: 'sign', follow: { chainId: 143, network: 'x', prepared: { ...prepared(143), safeTxHash: '0xother' } } }) }, looks({ 143: 'behind' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    await tick()
    expect([w.run().at, w.run().doing, w.run().error, buttonOf(w.run()), w.run().given]).toEqual([143, 'tap', runCopy.changed('Monad'), 'Approve with passkey', []])
    expect(w.calls).not.toContain('send 143')
    await w.go()
    expect([w.run().at, w.calls.filter((c) => c === 'approve 143')]).toEqual(['end', ['approve 143']])
  })

  test('the copy refused: it is not used again, and the reason is beside the new approval; busy, the same one goes when the person asks', async () => {
    wait.handed = 0
    const w = world({ 'send 143': () => { throw refused('BAD_SIGNATURE', 'It was refused.') } }, looks({ 143: 'behind' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    await tick(20)
    expect([w.run().error, buttonOf(w.run()), w.calls.filter((c) => c === 'send 143').length]).toEqual(['It was refused.', 'Approve with passkey', 1])
    let times = 0
    const v = world({ 'send 143': () => { if (!times++) throw new ApiRequestError(503, { error: 'Busy.', code: 'OPERATOR_BUSY' }) } }, looks({ 143: 'behind' }), [143])
    await toBase(v, nets({ 143: 'in-sync' }))
    await v.go()
    await tick(20)
    expect([v.run().error, buttonOf(v.run())]).toEqual(['Busy.', 'Try again'])
    await v.go()
    await tick()
    expect([v.run().at, said(v).filter((c) => c.startsWith('sign'))]).toEqual(['end', ['sign 143']])
  })

  test('the Worker began to send it a moment before: the copy is kept, it is waited for, and nobody is told that it was refused', async () => {
    Object.assign(wait, { handed: 0, every: 20 })
    let state: 'sign' | 'pending' = 'sign'
    const w = world({ 'ask 143': () => { if (state === 'pending') throw new Error(FOLLOW_PENDING) }, 'send 143': () => { state = 'pending'; throw new ApiRequestError(409, { error: 'That approval is not known.', code: 'BACKUP_NOT_NAMED' }) } }, looks({ 143: 'behind' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    await new Promise((r) => setTimeout(r, 70))
    expect([w.hint(), w.run().error, w.run().given?.length]).toEqual(['Mamoru is checking whether it reached Monad.', undefined, 1])
    // The Worker's did not arrive: the same approval is still good, with no prompt.
    state = 'sign'
    await new Promise((r) => setTimeout(r, 40))
    expect([w.run().error, buttonOf(w.run()), w.run().given?.length]).toEqual([runCopy.again('Monad'), 'Try again', 1])
  })

  test('the copy never arrives: it goes once by itself, and then once for each tap, with no prompt', async () => {
    wait.handed = 0
    let down = true
    const w = world({ 'send 143': () => { if (down) throw new TypeError('Load failed') } }, looks({ 143: 'behind' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    await tick(30)
    const sends = () => w.calls.filter((c) => c === 'send 143').length
    expect([sends(), w.run().doing, w.run().error, buttonOf(w.run())]).toEqual([1, 'tap', runCopy.again('Monad'), 'Try again'])
    await w.go()
    await tick(30)
    expect([sends(), w.run().doing]).toEqual([2, 'tap'])
    down = false
    await w.go()
    await tick()
    expect([w.run().at, sends(), w.calls.filter((c) => c.startsWith('sign')).length]).toEqual(['end', 3, 1])
  })

  test('sent by the Worker and nobody says that it arrived: the line says that it is looked for, and never that it can be closed', async () => {
    Object.assign(wait, { every: 3, handed: 15 })
    const w = world({ 'approve 8453': (signed) => (signed(), { state: 'done', next: [143] }) }, looks({ 143: 'behind' }, { 143: 'pending' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    const heard = new Set<string | undefined>()
    for (let i = 0; i < 12; i++) {
      heard.add(w.hint())
      await new Promise((r) => setTimeout(r, 4))
    }
    expect([...heard]).toEqual(['Mamoru is sending it to Monad. Nothing to approve now.', 'Mamoru is checking whether it reached Monad.'])
    expect(said(w)).toEqual(['sign 143', 'approve 8453'])
  })

  test('the same on a network that is looked at after the time of the Worker, or after a reload; sent from here and taken, it says so', async () => {
    Object.assign(wait, { handed: 0, every: 20 })
    let answer: () => unknown = () => { throw new Error(FOLLOW_PENDING) }
    const w = world({ 'ask 143': () => answer(), 'send 143': () => ({ state: 'pending' }) }, looks({ 143: 'pending' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    await tick(5)
    // One look with no wait before it; the next one is on its way.
    expect([w.run().doing, w.hint()]).toEqual(['network', 'Mamoru is checking whether it reached Monad.'])
    // It did not arrive: the same approval goes from here, and the operator has it.
    let asked = 0
    answer = () => { if (asked++) throw new Error(FOLLOW_PENDING) }
    await new Promise((r) => setTimeout(r, 50))
    expect([w.calls.filter((c) => c === 'send 143').length, w.hint()]).toEqual([1, 'Monad is confirming it. You can close this.'])
  })

  test('its time is over while the page slept, or another tab deleted it: the copy is not used, and a new approval is asked for', async () => {
    for (const over of ['slept', 'deleted', 'ended'] as const) {
      wait.handed = 0
      const w = world({ 'send 143': () => { throw new TypeError('Load failed') } }, looks({ 143: 'behind' }), [143])
      await toBase(w, nets({ 143: 'in-sync' }))
      await w.go()
      await tick(30)
      const sends = () => w.calls.filter((c) => c === 'send 143').length
      expect([sends(), buttonOf(w.run())]).toEqual([1, 'Try again'])
      const [key, kept] = [...store].find(([k]) => k.includes(w.deps.accountKey))!
      if (over === 'slept') setSystemTime(new Date(Date.now() + 31 * 60_000))
      else if (over === 'deleted') store.set(key, JSON.stringify({ ...JSON.parse(kept), next: [] }))
      // It ended there, or somebody signed out.
      else store.delete(key)
      await w.go()
      await tick()
      setSystemTime()
      expect([sends(), w.run().error, buttonOf(w.run()), w.run().given, w.record()[0]?.next ?? []]).toEqual([1, runCopy.approveExpired, 'Approve with passkey', [], []])
    }
  })

  test('two tabs of the same change: what one deleted does not come back when the other ends a network', async () => {
    let hold = () => {}
    const w = world({ 'ask 143': () => new Promise((r) => (hold = () => r(undefined))), 'ask 1': () => new Promise(() => {}) }, () => nets({ 143: 'behind', 1: 'behind' }, signer))
    const kept = (...chains: number[]) => JSON.stringify({ op: 'add', kind: 'passkey', who: NEW, since: Date.now(), page: 'before', sent: true, next: chains.map((c) => ({ chainId: c, safeTxHash: `0x${c}` })) })
    const key = `mamoru.signerRun.${w.deps.accountKey}.t1`
    store.set(key, kept(143, 1))
    resumeRun(w.deps, nets({ 143: 'behind', 1: 'behind' }, signer), null)
    await tick()
    store.set(key, kept(143))
    hold()
    await tick()
    expect([w.run().done, (JSON.parse(store.get(key)!) as { next: Given[] }).next]).toEqual([[BASE, 143], []])
    // The record itself gone while a read was on its way: what this tab took from it at its start is not used.
    const v = world({ 'ask 143': () => new Promise((r) => (hold = () => r(undefined))) }, () => nets({ 143: 'behind' }, signer))
    const other = `mamoru.signerRun.${v.deps.accountKey}.t1`
    store.set(other, kept(143))
    resumeRun(v.deps, nets({ 143: 'behind' }, signer), null)
    await tick()
    store.delete(other)
    hold()
    await tick()
    expect([said(v), v.run().error]).toEqual([['ask 143'], runCopy.approveExpired])
  })

  test('the last prompt stays open past their time: nothing is sent, and it starts again', async () => {
    const w = world({ 'sign 143': () => void setSystemTime(new Date(Date.now() + 6 * 60_000)) }, undefined, [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    setSystemTime()
    expect([w.run().error, w.run().given, w.sentWith, w.calls.filter((c) => c === 'approve 8453')]).toEqual([runCopy.confirmExpired, [], [], []])
  })

  test('a removal: in step with a set that still has that signer is a read from before it, not its end', async () => {
    Object.assign(wait, { every: 5, handed: 60_000 })
    let owners = [WALLET, HOME] as string[]
    const w = world({ 'approve 8453': (signed) => (signed(), { state: 'done', next: [143] }) }, () => ({ ...nets({ 143: 'in-sync' }), owners }), [143])
    w.remove(nets({ 143: 'in-sync' }))
    await tick()
    for (let i = 0; i < 2; i++) await w.go()
    await new Promise((r) => setTimeout(r, 30))
    expect([w.lines(), w.run().given?.length]).toEqual([['8453 done', '143 given', 'networks waiting'], 1])
    owners = [HOME]
    await new Promise((r) => setTimeout(r, 30))
    expect([w.run().at, said(w)]).toEqual(['end', ['sign 143', 'approve 8453']])
  })

  test('the list of networks comes late and without the one that is being approved: its line stays', async () => {
    let late: (n: SignerNetworks) => void = () => {}
    const w = world({}, () => new Promise<SignerNetworks>((r) => (late = r)) as never, [143])
    w.add('passkey')
    for (let i = 0; i < 3; i++) await w.go()
    expect(w.run().at).toBe(143)
    late(nets({ 1: 'in-sync' }))
    await tick()
    expect(w.lines().slice(2)).toEqual(['8453 given', '1 next', '143 now'])
  })

  test('storage off: the copy goes on while the page stays open', async () => {
    wait.handed = 0
    const off = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')!
    const no = () => { throw new Error('denied') }
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { length: 0, key: no, getItem: no, setItem: no, removeItem: no } })
    try {
      const w = world({}, looks({ 143: 'behind' }), [143])
      await toBase(w, nets({ 143: 'in-sync' }))
      await w.go()
      await tick(20)
      expect([w.run().at, said(w)]).toEqual(['end', ['sign 143', 'approve 8453', 'ask 143', 'send 143']])
    } finally {
      Object.defineProperty(globalThis, 'localStorage', off)
    }
  })

  test('the networks read while Base confirms leave out one that was approved: it is not the end until that one says so', async () => {
    wait.handed = 0
    let there = false
    const w = world({ 'ask 143': () => { if (!there) throw new Error(FOLLOW_PENDING) } }, () => nets({}, signer), [143])
    Object.assign(wait, { every: 10 })
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    await tick()
    expect([w.run().at, w.lines().slice(2), w.run().given?.length]).toEqual([143, ['8453 done', '143 given', 'networks waiting'], 1])
    there = true
    await new Promise((r) => setTimeout(r, 40))
    expect([w.run().at, runEnd(w.run())]).toEqual(['end', 'Passkey added on Base and Monad.'])
  })

  test('the networks read while Base confirms leave out one with no approval yet: it is asked before the end', async () => {
    const w = world({}, () => nets({}, signer))
    w.remove(nets({ 143: 'in-sync' }))
    await w.go()
    await w.go()
    await tick(20)
    expect([w.run().chains, w.run().at, w.calls.includes('ask 143')]).toEqual([[BASE, 143], 143, true])
    // One that says that it has no Safe is not in the list any more.
    const v = world({ 'ask 143': () => ({ state: 'none' }) }, () => nets({}, signer))
    v.remove(nets({ 143: 'in-sync' }))
    await v.go()
    await v.go()
    await tick(20)
    expect([v.run().chains, v.run().at]).toEqual([[BASE], 'end'])
  })

  test('the page reloaded, and the networks read leave out one that was approved: it is asked, and only its answer ends it', async () => {
    const kept = (...chains: number[]) => JSON.stringify({ op: 'add', kind: 'passkey', who: NEW, since: Date.now(), page: 'before', sent: true, next: chains.map((c) => ({ chainId: c, safeTxHash: `0x${c}` })) })
    // The only one; one beside another that is behind; one that could not be read.
    for (const [read, chains] of [[nets({}, signer), [143]], [nets({ 1: 'behind' }, signer), [143, 1]], [nets({ 143: 'unread' }, signer), [143]]] as const) {
      const w = world({}, () => read)
      store.set(`mamoru.signerRun.${w.deps.accountKey}.t1`, kept(...chains))
      expect(resumeRun(w.deps, read, null)).toBe(true)
      await tick(20)
      expect([w.run().at, said(w).filter((c) => c.startsWith('send')).sort(), store.size]).toEqual(['end', chains.map((c) => `send ${c}`).sort(), 0])
    }
    // All of them are listed and in step: nothing is left, and nothing is shown.
    const v = world({}, () => nets({ 143: 'in-sync' }, signer))
    store.set(`mamoru.signerRun.${v.deps.accountKey}.t1`, kept(143))
    expect([resumeRun(v.deps, nets({ 143: 'in-sync' }, signer), null), store.size]).toEqual([false, 0])
  })

  test('the page reloaded with networks read just before Base had it: they are read again, and each one is asked', async () => {
    // Another read, a moment later, has the passkey on Base: it is the one that nobody saved.
    for (const owners of [[HOME], undefined]) {
      const before = { ...nets({ 143: 'in-sync' }), owners }
      const w = world({}, () => nets({ 143: 'behind' }, signer))
      w.kept.push(pending)
      store.set(`mamoru.signerRun.${w.deps.accountKey}.t1`, JSON.stringify({ op: 'add', kind: 'passkey', who: NEW, since: Date.now(), page: 'before', sent: true, next: [{ chainId: 143, safeTxHash: '0x143' }] }))
      expect(resumeRun(w.deps, before, pending)).toBe(true)
      await tick(20)
      expect([w.calls[0], w.reads(), said(w).includes('send 143'), w.run().at, w.record()]).toEqual(['record', 1, true, 'end', []])
    }
  })

  test('the page reloaded with a second record of the same signer that was never sent: the approvals of the sent one go', async () => {
    const read = nets({ 143: 'behind' }, signer)
    const w = world({}, () => read)
    const one = { op: 'add', kind: 'passkey', who: NEW, since: Date.now(), page: 'before' }
    store.set(`mamoru.signerRun.${w.deps.accountKey}.t1`, JSON.stringify(one))
    store.set(`mamoru.signerRun.${w.deps.accountKey}.t2`, JSON.stringify({ ...one, since: one.since - 60_000, sent: true, next: [{ chainId: 143, safeTxHash: '0x143' }] }))
    expect(resumeRun(w.deps, read, null)).toBe(true)
    await tick(20)
    expect([w.run().at, said(w).includes('send 143')]).toEqual(['end', true])
  })

  test('signed out in another tab: a network that ends here does not bring the record back', async () => {
    let hold = () => {}
    const w = world({ 'approve 8453': (signed) => (signed(), new Promise((r) => (hold = () => r({ state: 'done', next: [143] })))) }, looks({ 143: 'behind' }), [143])
    await toBase(w, nets({ 143: 'in-sync' }))
    await w.go()
    expect(w.record()).toHaveLength(1)
    store.clear()
    hold()
    await tick()
    expect([w.run().done, w.record()]).toEqual([[BASE], []])
  })

  test('before another change is approved, nothing given for an earlier one is left in this browser', async () => {
    const w = world({}, undefined, [])
    const key = `mamoru.signerRun.${w.deps.accountKey}.old`
    store.set(key, JSON.stringify({ op: 'add', kind: 'wallet', who: WALLET, since: Date.now(), page: 'before', sent: true, next: [{ chainId: 143, safeTxHash: '0x143' }] }))
    w.remove(nets({}))
    await tick()
    expect((JSON.parse(store.get(key)!) as { next: Given[] }).next).toHaveLength(1)
    press(w.deps)
    expect((JSON.parse(store.get(key)!) as { next: Given[] }).next).toEqual([])
    await tick()
  })
})
