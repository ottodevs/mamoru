import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { Address } from '@mamoru/domain'
import { ApiRequestError, type SignerNetworks } from '../../src/web/api/client.ts'
import { buttonOf, linesOf, runEnd } from '../../src/web/components/approval-steps.tsx'
import { EXPIRED, FOLLOW_PENDING } from '../../src/web/lib/account-security.ts'
import { BASE, KEEP_MS, knowNetworks, leaveRun, openRun, press, resumeRun, runCopy, runKey, runOf, startAdd, startRemoval, wait, type RunDeps } from '../../src/web/lib/signer-run.ts'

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
const nets = (states: Record<number, string>, signer: SignerNetworks['signer'] = null, removes?: string): SignerNetworks => ({
  signer,
  networks: [143, 1].filter((c) => states[c]).map((chainId) => ({ chainId, state: states[chainId] as 'behind', ...(removes ? { removes } : {}) })),
})
const tick = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0))
}

let account = 0
/** An account with Safes on Base, Monad and Ethereum; `now` changes what one call answers, `calls` is every call in order. */
function world(now: Record<string, (...a: never[]) => unknown> = {}, networks: () => SignerNetworks | Promise<SignerNetworks> = () => nets({ 143: 'in-sync', 1: 'in-sync' })) {
  const calls: string[] = []
  const kept: (typeof pending)[] = []
  const did = async <T>(name: string, value: T, signed?: () => void): Promise<T> => {
    calls.push(name)
    const own = now[name]
    if (own) {
      const v = await (own as (s?: () => void) => unknown)(signed)
      if (v !== undefined) return v as T
    }
    signed?.()
    return value
  }
  const lib = {
    EXPIRED,
    FOLLOW_PENDING,
    expired: (t: string, n = Date.now()) => !(Date.parse(t) >= n),
    keptPasskey: () => second,
    pendingPasskeys: () => kept,
    createSecondPasskey: async (_a: unknown, _k: string, _h: Address, _b: boolean, made: (s: typeof second) => void) => {
      await did('create', null)
      made(second)
      return did('challenge', (kept.push(pending), { second, issued: {} }))
    },
    challengeAgain: () => did('challenge', { second, issued: {} }),
    prepareSecondPasskeyAdd: (_a: unknown, _k: string, _h: Address, _c: unknown, proved: () => void) => did('prepare', { kind: 'passkey', backup: NEW, prepared: prepared(BASE), second }, proved),
    prepareWalletAdd: async (_a: unknown, _k: string, _h: Address, _p: unknown, on: (w: string) => void) => {
      on('connected')
      await did('wallet', null)
      return did('prepare', { kind: 'wallet', backup: WALLET, prepared: prepared(BASE) }, () => on('proved'))
    },
    approveAdd: (_a: unknown, _k: string, _h: Address, _r: unknown, _c: unknown, _n: unknown, signed: () => void) => did('approve 8453', { state: 'done' }, signed),
    recordSecondPasskey: async () => (await did('record', NEW), kept.pop(), NEW),
    nextFollow: async (_a: unknown, _k: string, _h: Address, [c]: number[]) => did(`ask ${c}`, { chainId: c, network: 'x', prepared: prepared(c!) }),
    approveFollow: (_a: unknown, _k: string, _h: Address, f: { chainId: number }, _c: unknown, _n: unknown, signed: () => void) => did(`approve ${f.chainId}`, { state: 'done' }, signed),
  }
  const removal = {
    prepareOwnerRemoval: () => did('prepare removal', { kind: 'owner', owner: WALLET, prepared: prepared(BASE) }),
    approveRemoval: (_a: unknown, _k: string, _h: Address, _r: unknown, _c: unknown, _n: unknown, _w: unknown, signed: () => void) => did('approve 8453', { state: 'done' }, signed),
  }
  const api = { signerNetworks: async () => (calls.push('networks'), networks()), guardianStatus: () => did('owners', { state: 'deployed', owners: [NEW, HOME] }) }
  const deps = { api, lib, removal, accountKey: `run-${++account}`, home: HOME, credential: 'Zmlyc3Q', beta: false, changed: () => undefined } as unknown as RunDeps
  const key = runKey(deps.accountKey, HOME)
  return { deps, key, calls, kept, run: () => runOf(key)!, lines: () => linesOf(runOf(key)!, 'Zmlyc3Q').map((l) => `${l.id} ${l.state}`), go: async () => (press(deps), await tick()) }
}

const store = new Map<string, string>()
const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
const every = wait.every
beforeEach(() => {
  store.clear()
  wait.every = 0
  Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) }, configurable: true, writable: true })
})
afterEach(() => {
  wait.every = every
  if (real) Object.defineProperty(globalThis, 'localStorage', real)
  else delete (globalThis as Record<string, unknown>).localStorage
})

describe('a second passkey, line by line', () => {
  test('all the lines from the start, one tap each, one ask of each network, and the end names them', async () => {
    const w = world()
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync', 1: 'in-sync' }))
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
    const w = world({ 'approve 8453': (signed) => ((signed as unknown as () => void)(), new Promise<void>((r) => (answer = r))) })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
    await w.go()
    await w.go()
    press(w.deps)
    await tick()
    expect(w.lines().slice(2)).toEqual(['8453 waiting', '143 next'])
    const { id } = w.run()
    // Closed and opened: what the panel does then, with what the server says at that moment.
    leaveRun(w.key)
    openRun(w.key)
    expect(resumeRun(w.deps, nets({ 143: 'behind' }, { address: NEW, kind: 'passkey', onBase: true }), pending)).toBe(false)
    press(w.deps)
    expect(w.run().id).toBe(id)
    answer()
    await tick()
    leaveRun(w.key)
    openRun(w.key)
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    await w.go()
    expect(w.calls.filter((c) => /ask|approve/.test(c))).toEqual(['approve 8453', 'ask 143', 'approve 143'])
    expect(w.run().at).toBe('end')
    leaveRun(w.key)
    expect(w.run()).toBeUndefined()
  })

  test('that it can be closed is said only while nothing more has to be approved', async () => {
    const hold: Record<string, () => void> = {}
    const slow = (id: string) => (signed: never) => ((signed as unknown as () => void)(), new Promise<void>((r) => (hold[id] = r)))
    const w = world({ 'approve 8453': slow('8453'), 'approve 143': slow('143') })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
    const hint = () => linesOf(w.run(), 'Zmlyc3Q').find((l) => l.state === 'waiting')?.hint
    for (let i = 0; i < 3; i++) await w.go()
    expect(hint()).toBe('Base is confirming it. Nothing to approve.')
    hold['8453']!()
    await tick()
    await w.go()
    expect(hint()).toBe('Monad is confirming it. You can close this.')
    // It is true: closed there, it ends by itself with no tap.
    leaveRun(w.key)
    hold['143']!()
    await tick()
    expect(w.run().at).toBe('end')
    // The other networks not read yet: one of them may ask for an approval, so nothing is promised.
    const v = world({ 'approve 8453': slow('b') }, () => Promise.reject(new Error('down')))
    startAdd(v.deps, 'passkey', undefined)
    for (let i = 0; i < 3; i++) await v.go()
    expect(linesOf(v.run()).find((l) => l.state === 'waiting')?.hint).toBe('Base is confirming it. Nothing to approve.')
  })

  test('a prompt that was closed: the same line and button, and the next tap asks the same thing', async () => {
    let times = 0
    const w = world({ prepare: () => { if (!times++) throw closed() } })
    startAdd(w.deps, 'passkey', nets({}))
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
    startAdd(w.deps, 'passkey', nets({}))
    await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual(['create', 'Try again.', 'Try again'])
    // It is kept with the panel closed too: there is a passkey to finish.
    leaveRun(w.key)
    await w.go()
    expect(w.run().at).toBe('confirm')
    expect(w.calls).toEqual(['create', 'challenge', 'challenge'])
  })

  test('refused on a network: that line, its reason, and only that network is asked again', async () => {
    let times = 0
    const w = world({ 'approve 143': (signed) => { (signed as unknown as () => void)(); if (!times++) throw refused('BACKUP_NOT_NAMED', 'Nothing was sent.') } })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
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
      'approve 143': (signed) => { (signed as unknown as () => void)(); throw new TypeError('Load failed') },
      'ask 143': () => { asks++; if (asks === 2) throw new Error(FOLLOW_PENDING); if (asks > 2) return null },
    })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 4; i++) await w.go()
    await tick(20)
    expect(w.run().at).toBe('end')
    expect(w.calls.filter((c) => c === 'approve 143')).toHaveLength(1)
  })

  test('no answer from Base: its owners say whether it is there, and it is never approved twice', async () => {
    let reads = 0
    const w = world({
      'approve 8453': (signed) => { (signed as unknown as () => void)(); throw refused('BACKUP_PENDING') },
      owners: () => (++reads < 3 ? { state: 'deployed', owners: [HOME] } : undefined),
    })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    await tick(20)
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    expect(w.calls.filter((c) => /approve|owners|record/.test(c))).toEqual(['approve 8453', 'owners', 'owners', 'owners', 'record'])
  })

  test('refused on Base: a new proof, not a new passkey; refused for a while: the same approval', async () => {
    for (const [e, button] of [[refused('PREPARE_NOT_FOUND'), 'Try again'], [new ApiRequestError(503, { error: 'busy', code: 'OPERATOR_UNAVAILABLE' }), 'Approve with passkey']] as const) {
      let times = 0
      const w = world({ 'approve 8453': (signed) => { (signed as unknown as () => void)(); if (!times++) throw e } })
      startAdd(w.deps, 'passkey', nets({}))
      for (let i = 0; i < 3; i++) await w.go()
      expect([w.run().at, buttonOf(w.run())]).toEqual([BASE, button])
      while (w.run().at !== 'end') await w.go()
      expect(w.calls.filter((c) => c === 'create')).toHaveLength(1)
    }
  })

  test('an approval that expired is asked for again by itself, and the line says so', async () => {
    let times = 0
    const w = world({ 'approve 143': () => { if (!times++) throw new Error(EXPIRED) } })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 4; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([143, runCopy.approveExpired, 'Approve with passkey'])
    await w.go()
    expect(w.run().at).toBe('end')
  })

  test('its details not saved: on the line of Base, and the other networks wait for it', async () => {
    let times = 0
    const w = world({ record: () => { if (!times++) throw new Error('down') } })
    startAdd(w.deps, 'passkey', nets({ 143: 'in-sync' }))
    for (let i = 0; i < 3; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([BASE, runCopy.notRecorded, 'Finish'])
    await w.go()
    expect(w.run().at).toBe(143)
  })

  test('networks not read at the first tap: asked before the line after Base, never taken as none', async () => {
    let reads = 0
    const w = world({}, () => (++reads === 1 ? Promise.reject(new Error('down')) : nets({ 143: 'behind' })))
    startAdd(w.deps, 'passkey', undefined)
    expect(w.lines()).toEqual(['create now', 'confirm next', '8453 next'])
    for (let i = 0; i < 3; i++) await w.go()
    expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual([BASE, runCopy.networksUnread, 'Check again'])
    await w.go()
    expect(w.lines().slice(2)).toEqual(['8453 done', '143 now'])
    // Read while it goes on: the lines are there before their turn.
    const v = world()
    startAdd(v.deps, 'passkey', undefined)
    knowNetworks(v.key, nets({ 1: 'in-sync' }))
    expect(v.lines()).toEqual(['create now', 'confirm next', '8453 next', '1 next'])
  })
})

test('a wallet: its own first lines, its address before the approval, and a refusal in it keeps it connected', async () => {
  let times = 0
  let opened = 0
  const w = world({ wallet: () => { if (!times++) throw Object.assign(new Error('User rejected'), { code: 4001 }) } })
  startAdd(w.deps, async () => (opened++, {} as never), nets({ 143: 'in-sync' }))
  expect(linesOf(w.run()).map((l) => l.text).slice(0, 2)).toEqual(['Connect your wallet', 'Confirm it in your wallet'])
  await w.go()
  expect([w.run().at, w.run().error, buttonOf(w.run())]).toEqual(['confirm', runCopy.walletCancelled, 'Confirm in wallet'])
  await w.go()
  expect(linesOf(w.run())[0]!.text).toBe('Connect your wallet 0x5a7e…aaaa')
  while (w.run().at !== 'end') await w.go()
  expect([opened, runEnd(w.run())]).toEqual([1, 'Wallet added on Base and Monad.'])
})

test('#636: refused because another network waits for the last signer: that one first, then the same passkey goes on', async () => {
  let times = 0
  const w = world({ prepare: () => { if (!times++) throw refused('BACKUP_FOLLOWERS_BEHIND', 'Finish adding your last signer on Ethereum first.') } }, () => nets({ 143: 'in-sync', 1: 'behind' }, { address: WALLET, kind: 'wallet', onBase: true }))
  startAdd(w.deps, 'passkey', nets({ 143: 'in-sync', 1: 'in-sync' }))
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
  startRemoval(w.deps, WALLET, 'wallet', nets({ 143: 'in-sync' }))
  await tick()
  expect(w.lines()).toEqual(['8453 now', '143 next'])
  leaveRun(w.key, 'remove')
  expect(w.run()).toBeUndefined()
  startRemoval(w.deps, WALLET, 'wallet', nets({ 143: 'in-sync' }))
  await tick()
  await w.go()
  leaveRun(w.key, 'remove')
  expect(w.lines()).toEqual(['8453 done', '143 now'])
  await w.go()
  expect(runEnd(w.run())).toBe('Signer removed on Base and Monad.')
})

describe('after a reload, from what the server and the chains say', () => {
  const signer = { address: NEW, kind: 'passkey', onBase: true } as const
  const back = async (n: SignerNetworks, stranded: typeof pending | null = null, keptRun: object | null = null, unsaved = false) => {
    const w = world({ 'ask 143': () => (n.networks[0]?.state === 'pending' ? new Promise(() => undefined) : undefined) })
    if (keptRun) store.set(`mamoru.signerRun.${w.deps.accountKey}`, JSON.stringify({ op: 'add', kind: 'passkey', who: NEW, since: Date.now(), second: pending, ...keptRun }))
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
    expect(w.calls).toEqual(['owners'])
    expect(w.run().at).toBe('end')
  })
})
