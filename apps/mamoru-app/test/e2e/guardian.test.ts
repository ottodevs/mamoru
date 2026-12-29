import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianChangeTx, guardianSetupTx, RECOVERY_MODULE, type GuardianStatusJson } from '@mamoru/account/guardian'
import type { Address } from '@mamoru/domain'
import { baseRegistry } from '@mamoru/registry'
import { approveCancel, checkCancelPrepared, NOT_CONFIRMED, prepareCancel } from '../../src/web/lib/account-security.ts'
import { checkPrepared, type GuardianToSign } from '../../src/web/lib/guardian.ts'

// otto/mamoru#512: the browser checks a guardian prepare again before the passkey is asked.
const SAFE = getAddress('0x5262a1b0c0ffee00000000000000000000025ed0')
const FILE = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
/** As the operator answers: a setup names its guardian. */
const as = (action: 'setup' | 'cancel', tx: ReturnType<typeof cancelRecoveryTx>, guardian = FILE): GuardianToSign => ({
  prepareId: 'p',
  action,
  safe: SAFE,
  chainId: 8453,
  safeTxHash: safeTxHashOf(SAFE, 8453, tx),
  tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() },
  ...(action === 'setup' ? { guardian } : {}),
  expiresAt: 'x',
})

const LONG = getAddress('0x9BacD92F4687Db306D7ded5d4513a51EA05df25b')
const SENTINEL = getAddress('0x0000000000000000000000000000000000000001')
const DAY = 86_400

describe('guardian prepare, checked in the browser', () => {
  const setup = guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })
  test('exactly the setup for this file, or exactly the cancel, on this Safe', () => {
    expect(() => checkPrepared(as('setup', setup), SAFE, FILE)).not.toThrow()
    expect(() => checkCancelPrepared(as('cancel', cancelRecoveryTx(2n, RECOVERY_MODULE)), SAFE, RECOVERY_MODULE)).not.toThrow()
  })
  test('anything else is refused: an owner add, another file, another Safe, a wrong hash, a cancel posing as a setup', () => {
    expect(() => checkPrepared(as('setup', addOwnerTx(SAFE, FILE, 2n)), SAFE, FILE)).toThrow()
    expect(() => checkPrepared(as('setup', setup), SAFE, getAddress(`0x${'12'.repeat(20)}`))).toThrow()
    expect(() => checkPrepared(as('setup', setup), getAddress(`0x${'34'.repeat(20)}`), FILE)).toThrow()
    expect(() => checkPrepared({ ...as('setup', setup), safeTxHash: `0x${'00'.repeat(32)}` }, SAFE, FILE)).toThrow()
    const cancel = as('cancel', cancelRecoveryTx(2n, RECOVERY_MODULE))
    expect(() => checkPrepared(cancel, SAFE, FILE)).toThrow()
    expect(() => checkPrepared({ ...cancel, action: 'setup' }, SAFE, FILE)).toThrow()
    expect(() => checkPrepared({ ...as('setup', setup), action: 'cancel' }, SAFE, FILE)).toThrow()
    // The same Safe address on another chain: refused.
    expect(() => checkPrepared({ ...as('setup', setup), chainId: 143, safeTxHash: safeTxHashOf(SAFE, 143, setup) }, SAFE, FILE)).toThrow()
  })
})

describe('otto/mamoru#615: what an approval does, checked and named in the browser', () => {
  const evil = getAddress(`0x5a7e${'0e'.repeat(18)}`)
  const held = getAddress(`0x5a7e${'0a'.repeat(18)}`)
  /** As an operator that builds it, and says so, answers. */
  const setup = (add: Address[], leaves?: Address[], says: Partial<GuardianToSign> = {}): GuardianToSign => {
    const change = { module: RECOVERY_MODULE, enable: true, add, ...(leaves ? { from: { module: LONG, prev: SENTINEL, guardians: leaves } } : {}) }
    return { ...as('setup', guardianChangeTx(SAFE, change, 2n)), enables: true, module: RECOVERY_MODULE, waitSeconds: 7 * DAY, guardians: add, ...(change.from ? { from: change.from } : {}), ...says }
  }

  test('a guardian nobody asked for is refused, beside the file or in a move, and so is an answer that keeps it quiet', () => {
    for (const p of [setup([FILE, evil]), setup([evil]), setup([FILE, evil, held], [held]), setup([FILE, evil], undefined, { guardians: [FILE] }), setup([FILE, evil], [evil], { guardians: [FILE] }), setup([FILE, evil], [evil], { from: undefined })]) expect(() => checkPrepared(p, SAFE, FILE)).toThrow('could not confirm')
  })

  test('from the transaction itself: every guardian it adds, the module they go on and its wait, which must be the one it says', () => {
    const file = { adds: [{ address: FILE, asked: true }], module: RECOVERY_MODULE, waitSeconds: 7 * DAY }
    expect(checkPrepared(setup([FILE]), SAFE, FILE)).toEqual(file)
    // An operator from before otto/mamoru#615 says neither.
    expect(checkPrepared(as('setup', guardianSetupTx(SAFE, FILE, 2n, { registry: baseRegistry })), SAFE, FILE)).toEqual(file)
    for (const waitSeconds of [14 * DAY, 7 * DAY + 1, 0, '604800' as unknown as number, undefined]) expect(() => checkPrepared(setup([FILE], undefined, { waitSeconds }), SAFE, FILE)).toThrow('could not confirm')
  })

  test('never to a module that does not wait longer, whoever it takes along', () => {
    expect(() => checkPrepared(setup([held, FILE], [held]), SAFE, FILE)).toThrow('could not confirm')
  })
})

describe('otto/mamoru#615: the cancel is of the recovery the owner was shown', () => {
  const q = (module: Address, due: number) => ({ module: module.toLowerCase(), executeAfter: String(due), approvals: '1', newThreshold: '1', newOwners: [FILE] })
  const iso = (due: number) => new Date(due * 1000).toISOString()
  /** The module of an operator from before is absent. */
  const status = (...waiting: { module?: string }[]) => ({ state: 'deployed', request: waiting[0] ?? null, ...(waiting.length > 1 ? { requests: waiting } : {}) }) as unknown as GuardianStatusJson
  const api = (s: GuardianStatusJson, builds?: Address) => {
    const asked: string[] = []
    return {
      asked,
      guardianStatus: async () => (asked.push('status'), s),
      guardianCancelPrepare: async (_k: string, { module }: { module: string }) => {
        asked.push(module)
        const on = builds ?? getAddress(module)
        return { ...as('cancel', cancelRecoveryTx(2n, on)), module: on }
      },
    }
  }

  test('with two that wait: the one of the module, or the one that ends then; the other one is never signed', async () => {
    const two = status(q(RECOVERY_MODULE, 1_797_000_000), q(LONG, 1_798_000_000))
    for (const [shown, module, reads] of [[{ module: LONG.toLowerCase() }, LONG, false], [{ executeAfter: iso(1_798_000_000) }, LONG, true], [{ executeAfter: iso(1_797_000_000) }, RECOVERY_MODULE, true], [undefined, RECOVERY_MODULE, true]] as const) {
      const a = api(two)
      expect((await prepareCancel(a, 'k', SAFE, shown)).module).toBe(module)
      expect(a.asked).toEqual([...(reads ? ['status'] : []), module])
    }
    // The answer is the cancel of the other.
    await expect(prepareCancel(api(two, RECOVERY_MODULE), 'k', SAFE, { module: LONG })).rejects.toThrow(NOT_CONFIRMED)
    await expect(prepareCancel(api(two, LONG), 'k', SAFE, { executeAfter: iso(1_797_000_000) })).rejects.toThrow(NOT_CONFIRMED)
  })

  test('one that is not there any more, a Safe that was not read, or a module Mamoru does not know: nothing is asked for', async () => {
    const one = status(q(LONG, 1_798_000_000))
    for (const [a, shown, says] of [
      [api(one), { executeAfter: iso(1_797_000_000) }, 'not waiting any more'],
      [api(status()), undefined, 'not waiting any more'],
      [api({ state: 'not-read' } as GuardianStatusJson), { executeAfter: iso(1_798_000_000) }, 'could not read'],
      [api(one), { module: FILE }, NOT_CONFIRMED],
    ] as const) {
      await expect(prepareCancel(a, 'k', SAFE, shown)).rejects.toThrow(says)
      expect(a.asked.filter((x) => x !== 'status')).toEqual([])
    }
  })

  test('an operator from before names no module: the one it knew', async () => {
    const { module: _, ...old }: { module?: string } = q(RECOVERY_MODULE, 1_797_000_000)
    for (const shown of [{ module: undefined }, undefined, { executeAfter: iso(1_797_000_000) }]) expect((await prepareCancel(api(status(old)), 'k', SAFE, shown)).module).toBe(RECOVERY_MODULE)
  })

  test('the cancel alone, labelled as one, on this Safe, on Base, with its own hash', async () => {
    const ok = { ...as('cancel', cancelRecoveryTx(2n, LONG)), module: LONG }
    expect(() => checkCancelPrepared(ok, SAFE, LONG)).not.toThrow()
    expect(() => checkCancelPrepared(ok, SAFE, RECOVERY_MODULE)).toThrow(NOT_CONFIRMED)
    for (const over of [{ module: undefined }, { module: RECOVERY_MODULE }, { chainId: 143 }, { action: 'setup' as const }, { safeTxHash: `0x${'00'.repeat(32)}` as const }]) expect(() => checkCancelPrepared({ ...ok, ...over }, SAFE, LONG)).toThrow(NOT_CONFIRMED)
    await expect(approveCancel({ guardianCancel: async () => ({ state: 'done', status: status() }) }, 'k', SAFE, { ...ok, module: RECOVERY_MODULE }, 'cred')).rejects.toThrow(NOT_CONFIRMED)
  })
})

describe('the Security panel sets up the recovery file in two parts (#512)', () => {
  test('prepare opens the picked file and checks the setup; the setup for another file is refused before the passkey', async () => {
    const { createRecoveryFile } = await import('../../src/web/lib/recovery-file.ts')
    const { prepareGuardianSetup } = await import('../../src/web/lib/guardian.ts')
    const file = await createRecoveryFile('blue-river-candle-42-agent', { n: 2 ** 10 })
    const other = getAddress(`0x${'12'.repeat(20)}`)
    const answer = (guardian: string) => async (url: string | URL | Request, init?: RequestInit) => {
      const path = String(url)
      const body = path.endsWith('/challenge')
        ? { nonce: 'nonce-0001-test', issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), guardian: file.address, message: '' }
        : as('setup', guardianSetupTx(SAFE, getAddress(guardian), 2n, { registry: baseRegistry }), getAddress(guardian))
      void init
      return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const real = globalThis.fetch
    try {
      globalThis.fetch = answer(file.address) as typeof fetch
      const ready = await prepareGuardianSetup('k', SAFE, JSON.parse(JSON.stringify(file.keystore)), 'blue-river-candle-42-agent')
      expect([ready.guardian, ready.adds]).toEqual([getAddress(file.address), [{ address: getAddress(file.address), asked: true }]])
      globalThis.fetch = answer(other) as typeof fetch
      await expect(prepareGuardianSetup('k', SAFE, file.keystore, 'blue-river-candle-42-agent')).rejects.toThrow('could not confirm')
      await expect(prepareGuardianSetup('k', SAFE, file.keystore, 'wrong-password-12345')).rejects.toThrow()
    } finally {
      globalThis.fetch = real
    }
  })
})
