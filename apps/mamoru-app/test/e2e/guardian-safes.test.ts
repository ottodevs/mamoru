import { afterEach, describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { Address, OwnerSignature } from '@mamoru/domain'
import { safeTxHashOf, SENTINEL } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianChangeTx, guardianSetupTx, revokeGuardianTx, RECOVERY_MODULE, type GuardianChange } from '@mamoru/account/guardian'
import { accountGuardians as joined, accountSafe, type AccountSafeJson, type SafeRole } from '@mamoru/account/guardian/every-safe'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import { monadRegistry, registryFor } from '@mamoru/registry'
import { notOurs, ownCall } from '../own-call.ts'
import { accountGuardians, prepareCancelOn, prepareCloseOn, prepareGuardianOn, prepareRemoveOn, sendThere, withBuiltTeamThere } from '../../src/web/lib/guardian-safes.ts'

// otto/mamoru#613 (spec 018 RC-10 to RC-14): the guardians on every Safe of the account, in the browser. What the passkey is asked for on
// another network is exactly what its owner sees missing there, on that Safe, whatever the Worker answers.
const at = (n: string) => getAddress(`0x5a7e${n.repeat(18)}`) as Address
const [HOME, MONAD, FILE, TEAM, OTHER, OWNER] = [at('50'), at('51'), at('f1'), at('7e'), at('0e'), at('0a')]
const NO = 'could not confirm'
const BUILT = [{ address: TEAM.toLowerCase(), keys: 2 as const }]

const json = (t: { to: Address; data: `0x${string}`; operation: 0 | 1; nonce: bigint }) => ({ to: t.to, value: '0' as const, data: t.data, operation: t.operation, nonce: t.nonce.toString() })
const setup = (chainId: number, safe: Address, add: Address[], change: Partial<GuardianChange> = {}) => {
  const c = { module: RECOVERY_MODULE, enable: true, add, ...change }
  const tx = guardianChangeTx(safe, c, 2n, { registry: registryFor(chainId) })
  return { prepareId: 'p', action: 'setup', safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: json(tx), guardian: add[0], guardians: add, enables: c.enable, module: c.module, waitSeconds: 604_800, expiresAt: 'x' }
}
const removal = (chainId: number, safe: Address, prev: Address, guardian: Address, left: bigint) => {
  const tx = revokeGuardianTx(prev, guardian, left, 2n, RECOVERY_MODULE)
  return { prepareId: 'p', action: 'remove', safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: json(tx), guardian, module: RECOVERY_MODULE, expiresAt: 'x' }
}
const presign = (g: Address[], more = {}) => ({ chainId: 143, remote: MONAD, guardian: g[0], guardians: g, step: 'presign', tx: json(v4RemoteGuardianTx({ address: MONAD }, [OWNER], g, monadRegistry)), safeTxHash: v4RemoteGuardianHash({ address: MONAD, chainId: 143 }, [OWNER], g, monadRegistry), ...more })

/** One Safe as the operator reads it. `g` null: it is not created. `passkeys`: a new one can sign there. */
const safe = (chainId: 8453 | 1 | 143, role: SafeRole, g: Address[] | null, team: Address | null = TEAM, passkeys = true): AccountSafeJson =>
  accountSafe({
    chainId,
    safe: chainId === 143 ? MONAD : HOME,
    role,
    known: true,
    waitSeconds: 604_800,
    names: { file: FILE, team },
    passkeys,
    registry: registryFor(chainId),
    read: g ? { kind: 'safe', owners: [OWNER], threshold: 1n, nonce: 2n, guard: `0x${'0'.repeat(40)}`, modules: [RECOVERY_MODULE], module: RECOVERY_MODULE, moduleEnabled: true, recoveryModulesOn: [RECOVERY_MODULE], guardians: g, guardianThreshold: 1n, requests: [], request: null } as never : { kind: 'none' },
  })
const account = (safes: AccountSafeJson[], teamOn = true) => joined(safes, { file: FILE, team: TEAM, teamOffered: !teamOn, teamKeys: 2, teamCounts: teamOn, createdWith: null, removing: null, waitSeconds: 604_800 })

const real = globalThis.fetch
afterEach(() => void (globalThis.fetch = real))
function answering(answer: unknown, status = 200) {
  const asked: [string, unknown][] = []
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (!ownCall(url)) return notOurs(url)
    asked.push([`${init?.method} ${String(url).split('/guardian')[1]}`, init?.body ? JSON.parse(String(init.body)) : null])
    return Response.json(answer, { status })
  }) as typeof fetch
  return asked
}

describe('the guardians of every Safe in the browser (#613)', () => {
  test('a set-up on Ethereum asks for what is missing there, by its network and Safe, and is checked to be that alone', async () => {
    const asked = answering(setup(1, HOME, [FILE, TEAM]))
    const ready = await prepareGuardianOn('k', HOME, safe(1, 'sibling', []), [FILE, TEAM])
    expect(ready).toMatchObject({ action: 'setup', asked: [FILE, TEAM], creates: false, checked: { module: RECOVERY_MODULE, waitSeconds: 604_800 } })
    expect(asked).toEqual([['POST /prepare', { chainId: 1, safe: HOME }]])
    answering(setup(1, HOME, [TEAM], { enable: false }))
    expect(await prepareGuardianOn('k', HOME, safe(1, 'sibling', [FILE]), [FILE.toLowerCase() as Address, TEAM]).catch(String)).toMatchObject({ asked: [TEAM] })
  })

  test('refused: another guardian, one more, one less, another Safe or network, another hash', async () => {
    const target = safe(1, 'sibling', [])
    const good = setup(1, HOME, [FILE])
    for (const bad of [setup(1, HOME, [OTHER]), setup(1, HOME, [FILE, OTHER]), setup(1, OTHER, [FILE]), setup(8453, HOME, [FILE]), setup(143, HOME, [FILE]), { ...good, safeTxHash: `0x${'00'.repeat(32)}` }, removal(1, HOME, SENTINEL, FILE, 0n)]) {
      answering(bad)
      await expect(prepareGuardianOn('k', HOME, target, [FILE])).rejects.toThrow(NO)
    }
    answering(good)
    await expect(prepareGuardianOn('k', HOME, target, [FILE, TEAM])).rejects.toThrow(NO)
  })

  test('nothing is asked for a Safe that has them, for the home, for one on Ethereum at another address, or for one that was not read', async () => {
    const asked = answering(setup(1, HOME, [FILE]))
    expect(await prepareGuardianOn('k', HOME, safe(1, 'sibling', [FILE]), [FILE])).toBeNull()
    await expect(prepareGuardianOn('k', HOME, safe(8453, 'home', []), [FILE])).rejects.toThrow(NO)
    await expect(prepareGuardianOn('k', OTHER, safe(1, 'sibling', []), [FILE])).rejects.toThrow(NO)
    await expect(prepareGuardianOn('k', HOME, { ...safe(1, 'sibling', []), state: 'not-read' }, [FILE])).rejects.toThrow('could not read')
    await expect(prepareGuardianOn('k', HOME, safe(1, 'sibling', null), [FILE])).rejects.toThrow('not created')
    await expect(prepareRemoveOn('k', HOME, safe(8453, 'home', [FILE]), FILE)).rejects.toThrow(NO)
    // Named the home of the account, on another network.
    await expect(prepareGuardianOn('k', HOME, { ...safe(1, 'sibling', []), role: 'home' }, [FILE])).rejects.toThrow(NO)
    await expect(prepareRemoveOn('k', HOME, safe(1, 'sibling', [TEAM]), FILE)).rejects.toThrow('not a recovery method')
    expect(asked).toEqual([])
  })

  test('the Safe on Monad that is not created yet: its first transaction, with exactly those guardians', async () => {
    const target = safe(143, 'v4-remote', null)
    const asked = answering(presign([FILE, TEAM], { credentialIds: ['c'] }))
    const ready = await prepareGuardianOn('k', HOME, target, [TEAM, FILE]).catch(String)
    expect(ready).toMatchObject({ creates: true, asked: [TEAM, FILE], prepared: { credentialIds: ['c'], safe: MONAD, chainId: 143 } })
    expect(asked).toEqual([['POST /remote/prepare', {}]])
    answering(presign([FILE], { guardians: undefined }))
    expect(await prepareGuardianOn('k', HOME, target, [FILE])).toMatchObject({ creates: true })
    for (const bad of [presign([FILE, OTHER]), presign([FILE]), presign([FILE, TEAM], { safeTxHash: `0x${'00'.repeat(32)}` })]) {
      answering(bad)
      await expect(prepareGuardianOn('k', HOME, target, [FILE, TEAM])).rejects.toThrow(NO)
    }
    const later = guardianSetupTx(MONAD, FILE, 1n, { registry: monadRegistry })
    for (const bad of [presign([FILE], { remote: OTHER }), presign([FILE], { step: 'blocked', tx: undefined }), presign([FILE], { step: 'setup' }), presign([FILE], { tx: json(later), safeTxHash: safeTxHashOf(MONAD, 143, later) })]) {
      answering(bad)
      await expect(prepareGuardianOn('k', HOME, target, [FILE])).rejects.toThrow('cannot be set up on this network')
    }
    answering({ step: 'present' })
    expect(await prepareGuardianOn('k', HOME, target, [FILE])).toBeNull()
  })

  test('a removal is of that guardian alone, as the owner sees that Safe', async () => {
    const target = safe(143, 'remote', [TEAM, FILE])
    const asked = answering(removal(143, MONAD, TEAM, FILE, 1n))
    expect(await prepareRemoveOn('k', HOME, target, FILE)).toMatchObject({ action: 'remove', guardian: FILE })
    expect(asked).toEqual([['POST /remove/prepare', { chainId: 143, safe: MONAD, guardian: FILE }]])
    const good = removal(143, MONAD, TEAM, FILE, 1n)
    for (const bad of [removal(143, MONAD, SENTINEL, TEAM, 1n), removal(143, MONAD, TEAM, FILE, 0n), removal(143, MONAD, SENTINEL, FILE, 1n), removal(1, MONAD, TEAM, FILE, 1n), removal(143, OTHER, TEAM, FILE, 1n), { ...good, safe: OTHER }, { ...good, chainId: 1 }, { ...good, module: undefined }, { ...good, module: OTHER }, { ...good, guardian: TEAM }, { ...good, safeTxHash: `0x${'00'.repeat(32)}` }, setup(143, MONAD, [FILE])]) {
      answering(bad)
      await expect(prepareRemoveOn('k', HOME, target, FILE)).rejects.toThrow(NO)
    }
    // The 14-day module: a recovery module of Ethereum's, and no contract at all on Monad.
    const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b') as Address
    const long = (chainId: number, at: Address) => {
      const tx = revokeGuardianTx(SENTINEL, FILE, 0n, 3n, LONG)
      return { ...removal(chainId, at, SENTINEL, FILE, 0n), tx: json(tx), safeTxHash: safeTxHashOf(at, chainId, tx), module: LONG }
    }
    answering(long(1, HOME))
    expect(await prepareRemoveOn('k', HOME, safe(1, 'sibling', [FILE]), FILE)).toMatchObject({ action: 'remove', guardian: FILE })
    answering(long(143, MONAD))
    await expect(prepareRemoveOn('k', HOME, safe(143, 'remote', [FILE]), FILE)).rejects.toThrow(NO)
  })

  test('the approval goes with its network and Safe; one for a Safe that is not created is kept', async () => {
    const sig = { prepareId: 'p', authenticatorData: 'AA', clientDataJSON: 'BB', signature: 'CC', credentialId: 'c' } as OwnerSignature
    let asked = answering(setup(1, HOME, [FILE]))
    const there = (await prepareGuardianOn('k', HOME, safe(1, 'sibling', []), [FILE]))!
    asked = answering({ state: 'done' })
    expect(await sendThere('k', there, sig)).toEqual({ state: 'done' })
    expect(asked).toEqual([['POST ', { ...sig, chainId: 1, safe: HOME }]])
    answering(removal(143, MONAD, SENTINEL, FILE, 0n))
    const off = await prepareRemoveOn('k', HOME, safe(143, 'remote', [FILE]), FILE)
    asked = answering({ state: 'done' })
    await sendThere('k', off, sig)
    expect(asked).toEqual([['POST /remove', { ...sig, chainId: 143, safe: MONAD, guardian: FILE }]])
    answering(presign([FILE]))
    const first = (await prepareGuardianOn('k', HOME, safe(143, 'v4-remote', null), [FILE]))!
    asked = answering({ step: 'presigned' })
    expect(await sendThere('k', first, sig)).toEqual({ state: 'kept' })
    const { prepareId: _, ...assertion } = sig
    expect(asked).toEqual([['POST /remote', { ...assertion, safeTxHash: first.prepared.safeTxHash }]])
    answering({ message: 'no', code: 'GUARDIAN_BUSY' }, 409)
    await expect(sendThere('k', there, sig)).rejects.toMatchObject({ code: 'GUARDIAN_BUSY' })
  })
})

describe('a recovery that is stopped on each Safe (#613, RC-26, RC-28)', () => {
  const LONG = getAddress('0x9bacd92f4687db306d7ded5d4513a51ea05df25b') as Address
  const END = '1798000000'
  const stop = (action: string, chainId: number, safe: Address, module: Address = RECOVERY_MODULE, more = {}) => {
    const tx = cancelRecoveryTx(2n, module)
    return { prepareId: 'p', action, safe, chainId, safeTxHash: safeTxHashOf(safe, chainId, tx), tx: json(tx), guardian: null, module, executeAfter: END, expiresAt: 'x', ...more }
  }
  const EACH = [[8453, HOME], [1, HOME], [143, MONAD]] as const
  const ask = (action: string, target: { chainId: 8453 | 1 | 143; safe: Address }, module: Address = RECOVERY_MODULE) =>
    action === 'cancel' ? prepareCancelOn('k', HOME, target, { module, executeAfter: END }) : prepareCloseOn('k', HOME, target)

  test('on the home and on the others: the cancel alone, by its network and Safe, and its approval goes there', async () => {
    const sig = { prepareId: 'p', authenticatorData: 'AA', clientDataJSON: 'BB', signature: 'CC', credentialId: 'c' } as OwnerSignature
    for (const action of ['cancel', 'close'])
      for (const [chainId, safe] of EACH) {
        let asked = answering(stop(action, chainId, safe))
        const ready = await ask(action, { chainId, safe })
        expect(ready).toMatchObject({ action, target: { chainId, safe }, module: RECOVERY_MODULE, creates: false })
        expect(asked).toEqual([[`POST /${action}/prepare`, { chainId, safe, ...(action === 'cancel' ? { module: RECOVERY_MODULE } : {}) }]])
        asked = answering({ state: 'done' })
        expect(await sendThere('k', ready, sig)).toEqual({ state: 'done' })
        expect(asked).toEqual([[`POST /${action}`, { ...sig, chainId, safe }]])
      }
    answering(stop('cancel', 1, HOME, LONG))
    expect(await ask('cancel', { chainId: 1, safe: HOME }, LONG.toLowerCase() as Address)).toMatchObject({ module: LONG })
    // What the Safe that follows the home was made of goes back with its approval: the Worker tells by it whose Safe it is.
    const offer = { chainId: 143, address: MONAD, spec: { policyId: 'x' } }
    for (const action of ['cancel', 'close']) {
      answering(stop(action, 143, MONAD, RECOVERY_MODULE, { offer }))
      const ready = await ask(action, { chainId: 143, safe: MONAD })
      const asked = answering({ state: 'done' })
      await sendThere('k', ready, sig)
      expect(asked).toEqual([[`POST /${action}`, { ...sig, chainId: 143, safe: MONAD, offer }]])
    }
  })

  test('refused: another recovery than the one that was shown, another Safe, network or module, the other stop, anything beside the cancel', async () => {
    const target = { chainId: 1 as const, safe: HOME }
    for (const action of ['cancel', 'close']) {
      const good = stop(action, 1, HOME)
      for (const bad of [stop(action, 1, OTHER), stop(action, 8453, HOME), stop(action === 'cancel' ? 'close' : 'cancel', 1, HOME), { ...good, safe: OTHER }, { ...good, chainId: 8453 }, { ...good, module: LONG }, { ...good, module: OTHER }, { ...good, tx: { ...good.tx, value: '1' } }, { ...good, safeTxHash: `0x${'00'.repeat(32)}` }, { ...removal(1, HOME, SENTINEL, FILE, 0n), action, executeAfter: END }]) {
        answering(bad)
        await expect(ask(action, target)).rejects.toThrow(NO)
      }
      // No request leaves for a Safe that is not at the home's address where it has to be, nor for a network Mamoru is not on.
      const asked = answering(good)
      for (const no of [{ chainId: 8453, safe: OTHER }, { chainId: 1, safe: OTHER }, { chainId: 10, safe: HOME }]) await expect(ask(action, no as typeof target)).rejects.toThrow(NO)
      expect(asked).toEqual([])
    }
    // One that ends at another time, or waits on the other module, is another recovery.
    for (const bad of [stop('cancel', 1, HOME, RECOVERY_MODULE, { executeAfter: '1798000001' }), stop('cancel', 1, HOME, RECOVERY_MODULE, { executeAfter: undefined }), stop('cancel', 1, HOME, LONG)]) {
      answering(bad)
      await expect(ask('cancel', target)).rejects.toThrow(NO)
    }
    // Nor is one with no end the one that was shown, whatever was shown for it.
    for (const end of ['0', '', 'soon', 'Infinity', '-5']) {
      answering(stop('cancel', 1, HOME, RECOVERY_MODULE, { executeAfter: end }))
      await expect(prepareCancelOn('k', HOME, target, { module: RECOVERY_MODULE, executeAfter: end })).rejects.toThrow(NO)
    }
    const asked = answering(stop('cancel', 143, MONAD, LONG))
    await expect(ask('cancel', { chainId: 143, safe: MONAD }, LONG)).rejects.toThrow(NO)
    expect(asked).toEqual([])
  })
})

describe('the team on every Safe, only when this build knows it (#613, #615)', () => {
  const both = account([safe(8453, 'home', [FILE, TEAM]), safe(1, 'sibling', [FILE])])

  test('as the Worker says it, with the fewer keys of the two', async () => {
    const asked = answering(both)
    expect(await accountGuardians('k', undefined, BUILT)).toEqual(both)
    expect(asked).toEqual([['GET /safes', null]])
    expect(withBuiltTeamThere(both, [{ ...BUILT[0]!, keys: 1 }]).team.keys).toBe(1)
    expect(withBuiltTeamThere({ ...both, team: { ...both.team, keys: 1 } }, BUILT).team.keys).toBe(1)
  })

  test('a Safe that holds the file and where no recovery can end is not covered, whether or not this build knows the team', () => {
    const b = account([safe(8453, 'home', [FILE, TEAM]), safe(143, 'v4-remote', [FILE, TEAM], TEAM, false)])
    for (const built of [BUILT, []]) {
      const a = withBuiltTeamThere(b, built)
      expect([a.safes[1]!.ends, a.file.state, a.uncovered.map((u) => u.reason)]).toEqual([false, 'partial', b.uncovered.map((u) => u.reason)])
    }
    expect(b.uncovered).toContainEqual(expect.objectContaining({ chainId: 143, reason: 'no-passkey-signer' }))
  })

  test('one it does not know is a guardian nobody knows: the Safe that has it holds nothing that counts', () => {
    for (const built of [[], [{ address: OTHER.toLowerCase(), keys: 2 as const }]]) {
      const a = withBuiltTeamThere(both, built)
      expect(a.team).toEqual({ offered: false, address: null, on: 0, state: 'none', keys: null, counts: false })
      expect(a.file).toMatchObject({ address: FILE, on: 1, state: 'partial' })
      expect(a.safes[0]).toMatchObject({ holdsFile: false, holdsTeam: false, guardians: [{ address: FILE, kind: 'file' }, { address: TEAM, kind: 'other' }], blocked: { code: 'OTHER_GUARDIANS' } })
      expect(a.safes[1]).toEqual(both.safes[1]!)
      expect(a.uncovered).toEqual(both.uncovered)
    }
    // Offered and on none: it is not offered here.
    const off = account([safe(8453, 'home', [FILE])], false)
    expect(off.team).toMatchObject({ offered: true, address: TEAM })
    expect(withBuiltTeamThere(off, []).team).toMatchObject({ offered: false, address: null })
    expect(withBuiltTeamThere(off, []).file).toMatchObject({ on: 1, state: 'set' })
  })
})
