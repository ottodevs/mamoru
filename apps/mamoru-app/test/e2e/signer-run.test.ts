import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Address } from '@mamoru/domain'
import { ApiRequestError, type SignerNetworks } from '../../src/web/api/client.ts'
import { buttonOf, linesOf, runEnd, runTitle } from '../../src/web/components/approval-steps.tsx'
import { EXPIRED, FOLLOW_PENDING, OTHER_CHANGE } from '../../src/web/lib/account-security.ts'
import { BASE, forgetRuns, KEEP_MS, knowNetworks, leaveRun, limits, openRun, press, resumeRun, runCopy, runKept, runKey, runOf, startAdd, startRemoval, wait, type RunDeps } from '../../src/web/lib/signer-run.ts'

// otto/mamoru#675: a signer change under way is one per account and outside the panel. The panel of before asked the next network
// again each time it was opened, refused the approval of the first ask, and ended on its first buttons.

const HOME = '0x5a7e000000000000000000000000000000000001' as Address
const NEW = '0x5a7e000000000000000000000000000000000002' as Address
const WALLET = '0x5a7e00000000000000000000000000000000aaaa' as Address
const second = { credentialId: 'bmV3', x: '0x01', y: '0x02', owner: { address: NEW } }
const pending = { credentialId: 'bmV3', x: '0x01', y: '0x02', proxy: NEW } as const
const at = (ms: number) => new Date(Date.now() + ms).toISOString()
const prepared = (chainId: number) => ({ prepareId: `p${chainId}`, chainId, expiresAt: at(300_000) })
const closed = () => new DOMException('closed', 'NotAllowedError')
const refused = (code: string, error = 'no') => new ApiRequestError(409, { error, code })
/** The Worker got no answer either. */
const unheard = () => new ApiRequestError(503, { error: 'Mamoru did not hear back in time.', code: 'BACKUP_PENDING', unsure: true })
/** `removes`: what is behind is a removal of it. */
const nets = (states: Record<number, string>, signer: SignerNetworks['signer'] = null, removes?: string): SignerNetworks => ({
  signer,
  networks: [143, 1].filter((c) => states[c]).map((chainId) => ({ chainId, state: states[chainId] as 'behind', ...(states[chainId] === 'in-sync' ? {} : removes ? { removes } : signer ? { adds: signer.address } : {}) })),
})
const tick = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0))
}

let account = 0
type Answers = Record<string, (signed: () => void) => unknown>
/**
 * An account whose networks are what its run began with (or `networks`). `now` changes what one call answers, `calls` is every call
 * in order (`reads`: the networks). A network that approved has the change. Every answer comes through `api`, as in the app.
 */
function world(now: Answers = {}, networks?: () => SignerNetworks | Promise<SignerNetworks>) {
  const calls: string[] = []
  const kept: (typeof pending)[] = []
  const has = new Set<number>()
  const wanted: unknown[] = []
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
    prepareRemoval: () => did('prepare removal', { kind: 'owner', owner: WALLET, prepared: prepared(BASE) }),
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
    prepareSecondPasskeyAdd: (a: Api, _k: string, _h: Address, _c: unknown, proved: () => void) => a.prepare!({ kind: 'passkey', backup: NEW, prepared: prepared(BASE), second }, proved),
    prepareWalletAdd: async (a: Api, _k: string, _h: Address, _p: unknown, on: (w: string) => void) => {
      on('connected')
      await did('wallet', null)
      return a.prepare!({ kind: 'wallet', backup: WALLET, prepared: prepared(BASE) }, () => on('proved'))
    },
    approveAdd: async (a: Api, _k: string, _h: Address, _r: unknown, _c: unknown, _n: unknown, signed: () => void) => (await now.prompt?.(signed), a.backupOwner!(signed)),
    recordSecondPasskey: async (a: Api) => (await a.record!(), kept.pop(), NEW),
    followOn: (a: Api, _k: string, _h: Address, c: number, want: unknown) => (wanted.push(want), a.ask!(c)),
    approveFollow: (a: Api, _k: string, _h: Address, f: { chainId: number }, want: unknown, _c: unknown, _n: unknown, signed: () => void) => (wanted.push(want), a.backupOwnerFollowSubmit!(f.chainId, signed)),
  }
  const removal = {
    prepareOwnerRemoval: (a: Api) => a.prepareRemoval!(),
    approveRemoval: (a: Api, _k: string, _h: Address, _r: unknown, _c: unknown, _n: unknown, _w: unknown, signed: () => void) => a.signerRemove!(signed),
  }
  const deps = { api, lib, removal, accountKey: `run-${++account}`, home: HOME, credential: 'Zmlyc3Q', beta: false, changed: () => undefined } as unknown as RunDeps
  const key = runKey(deps.accountKey, HOME)
  return {
    deps,
    key,
    calls,
    kept,
    wanted,
    reads: () => reads,
    add: (how: Parameters<typeof startAdd>[1], n?: SignerNetworks) => (n && (said = n), startAdd(deps, how, n)),
    remove: (n: SignerNetworks) => ((said = n), startRemoval(deps, WALLET, 'wallet', n)),
    run: () => runOf(key)!,
    lines: () => linesOf(runOf(key)!, 'Zmlyc3Q').map((l) => `${l.id} ${l.state}`),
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
    expect(w.lines().slice(2)).toEqual(['8453 waiting', '143 next'])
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
    expect(w.hint()).toBe('Base is confirming it. Nothing to approve.')
    hold['8453']!()
    await tick()
    await w.go()
    // Approved, but nobody said that Mamoru has it: closing the page now could lose it.
    expect(w.hint()).toBe('Monad is confirming it. Nothing to approve.')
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
    expect([v.run().taken, v.hint()]).toEqual([true, 'Base is confirming it. Nothing to approve.'])
    // The same with the networks read: a new passkey still has to be saved after it.
    const u = world({ 'approve 8453': (signed) => { signed(); throw refused('BACKUP_PENDING') }, owners: () => ({ state: 'deployed', owners: [HOME] }) })
    u.add('passkey', nets({}))
    for (let i = 0; i < 3; i++) await u.go()
    expect([u.run().taken, u.hint()]).toEqual([true, 'Base is confirming it. Nothing to approve.'])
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
    expect(w.lines().at(-1)).toBe('143 waiting')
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
