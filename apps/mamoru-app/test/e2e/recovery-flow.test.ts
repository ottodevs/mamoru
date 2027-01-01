import { describe, expect, test } from 'bun:test'
import { getAddress } from 'viem'
import type { LeftOutWhy } from '@mamoru/account/guardian/recovery-every'
import { FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { progressFixture, RECOVERY_CASES } from '../../src/web/fixtures/recovery.ts'
import { accountOf, accountOfKit, dated, dayOf, dayText, endOf, forgetAttempt, isEnd, isRecoveryFile, isSpent, keepEnd, keepPasskey, keptPasskey, listOf, mayArrive, mayHoldMoney, moneyBehind, networkSays, recoveryCopy, recoveryProblem, type RecoveryProgress, type RecoveryTarget, saveAttempt, savedAttempt, stillOut, strokeOf, whyBehind } from '../../src/web/lib/recovery-flow.ts'

// otto/mamoru#497: what the recovery screens decide with no key, no prompt and no request.

const SAFE = getAddress(FIXTURE_ADDRESS)
const coded = (code: string, message = code) => Object.assign(new Error(message), { code })
const NOW = Date.parse('2026-12-29T12:00:00.000Z')
const DAY = 86_400_000

describe('the account', () => {
  test('a full address, with or without a checksum; a checksum that does not match is a typing error', () => {
    expect(accountOf(`  ${FIXTURE_ADDRESS.toLowerCase()} `)?.toLowerCase()).toBe(FIXTURE_ADDRESS.toLowerCase())
    const sum = accountOf('0x52908400098527886e0f7030069857d2e4169ee7')!
    expect(accountOf(sum)).toBe(sum)
    expect(accountOf('0x5AAEB6053F3E94C9b9A09f33669435E7Ef1BeAed')).toBeNull()
    for (const t of ['', '0x', '0x1234', FIXTURE_ADDRESS.slice(2), `${FIXTURE_ADDRESS}0`, 'vitalik.eth']) expect(accountOf(t)).toBeNull()
  })
  test('a kit names it; a recovery file is told apart, and its own address is never taken for the account', () => {
    expect(accountOfKit({ chainId: 8453, setup: {}, address: SAFE })).toBe(SAFE)
    expect(accountOfKit({ version: 3, address: FIXTURE_ADDRESS.slice(2), crypto: {} })).toBe('recovery-file')
    for (const j of [undefined, null, [], 'x', {}, { address: FIXTURE_ADDRESS }, { chainId: 8453, setup: {}, address: '0x12' }]) expect(accountOfKit(j)).toBeNull()
  })
})

describe('what went wrong', () => {
  test('each failure opens the screen that can fix it', () => {
    expect(recoveryProblem(coded('wrong-password'), false).at).toBe('password')
    expect(recoveryProblem(coded('not-a-keystore'), false).at).toBe('file')
    expect(recoveryProblem(coded('RECOVERY_NOT_OFFERED'), false).at).toBe('file')
    for (const c of ['PASSKEY_CANCELLED', 'RECOVERY_LEFT_OUT', 'RECOVERY_RATE_LIMITED', 'RECOVERY_UNAVAILABLE', 'RECOVERY_EXPIRED']) expect(recoveryProblem(coded(c), false).at).toBe('passkey')
  })
  test('a passkey that cannot be used is let go, and the way on is another one', () => {
    const c = 'RECOVERY_PASSKEY_REFUSED'
    expect(recoveryProblem(coded(c), false)).toMatchObject({ at: 'passkey', anew: true })
    expect(recoveryProblem(coded(c), false).text).toEndWith('nothing was sent. Create a new one.')
    // With an earlier request that can still arrive, which that passkey may open the account with: it stays.
    expect(recoveryProblem(coded(c), true, true).anew).toBeUndefined()
    expect(recoveryProblem(coded(c), true, true).text).toEndWith(recoveryCopy.stillOut)
    for (const c of ['PASSKEY_CANCELLED', 'RECOVERY_STALE', 'RECOVERY_UNKNOWN', 'RECOVERY_BUSY']) expect(recoveryProblem(coded(c), true).anew).toBeUndefined()
  })
  test('a passkey that signs already is kept, and the way on is to sign in with it', () => {
    const [now, out] = [false, true].map((o) => recoveryProblem(coded('RECOVERY_ALREADY_OWNER'), true, o))
    expect([now!.signsIn, now!.anew, out!.signsIn, out!.anew]).toEqual([true, undefined, true, undefined])
    expect(now!.text).toBe('This passkey already signs for your account, so nothing was sent. Sign in with it. If you cannot, create another one.')
    // The one from before can be what made it a signer: no other one is spoken of.
    expect(out!.text).toBe(`This passkey already signs for your account. Sign in with it. If you cannot, try again in a few minutes. ${recoveryCopy.stillOut}`)
    for (const c of ['RECOVERY_PASSKEY_REFUSED', 'RECOVERY_PENDING', 'RECOVERY_UNBOUND']) expect(recoveryProblem(coded(c), true).signsIn).toBeUndefined()
  })
  test('Mamoru named other signers than the account has: nothing was sent, and when to try again after a change', () => {
    const { at, text } = recoveryProblem(coded('RECOVERY_OWNERS_DIFFER'), false)
    expect([at, text]).toEqual(['passkey', 'Mamoru named other signers than your account has now, so nothing was sent. If they were changed just now, try again in half an hour. If it happens again, contact support.'])
  })
  test('Mamoru and a network do not say the same: which of them is wrong is not said, and there is somebody to ask when it does not pass', () => {
    const rest = 'If it was changed just now, try again in a minute. If it happens again, contact support.'
    const differ = coded('RECOVERY_NETWORKS_DIFFER')
    expect(recoveryProblem(differ, false)).toEqual({ at: 'passkey', help: true, text: `Mamoru and a network do not say the same of your account, so nothing was sent. ${rest}` })
    expect(recoveryProblem(differ, true, true)).toEqual({ at: 'passkey', help: true, text: `Mamoru and a network do not say the same of your account. ${rest} ${recoveryCopy.stillOut}` })
  })
  test('the way to support is there for each text that names it, and for no other', () => {
    const codes = ['RECOVERY_NETWORKS_DIFFER', 'RECOVERY_OTHER_GUARDIANS', 'RECOVERY_OTHER_HOME', 'RECOVERY_OWNERS_DIFFER', 'BUILD_MISMATCH', 'CHAIN_UNREADABLE', 'RECOVERY_LEFT_OUT', 'RECOVERY_ALREADY_OWNER', 'wrong-password', 'x']
    for (const out of [false, true]) for (const code of codes) expect([code, out, recoveryProblem(coded(code), false, out).help === true]).toEqual([code, out, /contact support/i.test(recoveryProblem(coded(code), false, out).text)])
    expect(codes.filter((code) => recoveryProblem(coded(code), false).help)).toEqual(codes.slice(0, 4))
  })
  test('with a passkey made, it says that one is kept, never that none was made', () => {
    expect(recoveryProblem(coded('wrong-password'), true).text).toEndWith(recoveryCopy.kept)
    expect(recoveryProblem(coded('PASSKEY_CANCELLED'), true).text).not.toContain('No passkey was made')
    expect(recoveryProblem(coded('PASSKEY_CANCELLED'), false).text).toContain('No passkey was made')
  })
  test('the message of an error is never shown: it may carry what it was given', () => {
    for (const code of ['BUILD_MISMATCH', 'PASSKEY_FAILED', 'PASSKEY_UNSUPPORTED', 'RECOVERY_STALE', 'RECOVERY_PENDING', 'RECOVERY_TARGET_REFUSED', 'RECOVERY_OTHER_GUARDIANS', 'RECOVERY_OTHER_HOME', 'RECOVERY_NETWORKS_DIFFER']) {
      const { text } = recoveryProblem(coded(code, 'hunter2'), false)
      expect(text).not.toContain('hunter2')
      expect(text).not.toBe('The recovery could not be started. Try again.')
    }
    for (const e of [new Error('bad password hunter2'), coded('EIO', 'hunter2'), coded('RECOVERY_DECRYPT_FAILED', 'hunter2'), coded('PASSKEY_ODD', 'hunter2'), 'hunter2', null]) expect(recoveryProblem(e, false).text).toBe('The recovery could not be started. Try again.')
  })
  test('with an earlier request that can still arrive, no failure says that nothing was sent, and each says to keep the passkey', () => {
    const codes = ['wrong-password', 'not-a-keystore', 'RECOVERY_NOT_OFFERED', 'RECOVERY_NOT_GUARDIAN', 'RECOVERY_LEFT_OUT', 'PASSKEY_CANCELLED', 'PASSKEY_UNSUPPORTED', 'PASSKEY_FAILED', 'RECOVERY_RATE_LIMITED', 'RECOVERY_UNAVAILABLE', 'OPERATOR_UNAVAILABLE', 'RECOVERY_EXPIRED', 'RECOVERY_CHALLENGE_EXPIRED', 'BUILD_MISMATCH', 'RECOVERY_TARGET_REFUSED', 'RECOVERY_OTHER_GUARDIANS', 'RECOVERY_OTHER_HOME', 'RECOVERY_STALE', 'RECOVERY_PENDING', 'RECOVERY_NOT_OFFERED_MULTICHAIN', 'RECOVERY_UNBOUND', 'RECOVERY_BUSY', 'CHAIN_UNREADABLE', 'RECOVERY_READ_UNAVAILABLE', 'ANYTHING_ELSE']
    for (const code of codes) {
      const [first, retry] = [recoveryProblem(coded(code), true), recoveryProblem(coded(code), true, true)]
      expect([code, first.text.includes(recoveryCopy.stillOut), retry.at]).toEqual([code, false, first.at])
      expect(retry.text, code).toEndWith(` ${recoveryCopy.stillOut}`)
      expect(retry.text, code).not.toMatch(/nothing|not started|could not be started|no passkey/i)
      // The error itself says it, when it comes from the start.
      expect(recoveryProblem(stillOut(coded(code)), true)).toEqual(retry)
    }
    expect([mayArrive(coded('RECOVERY_UNKNOWN')), mayArrive(stillOut('x')), mayArrive(coded('RECOVERY_STALE')), mayArrive(null)]).toEqual([true, true, false, false])
    expect(recoveryProblem(coded('RECOVERY_UNKNOWN'), true, true)).toEqual(recoveryProblem(coded('RECOVERY_UNKNOWN'), true))
  })
  test('a lost answer never says that nothing was sent', () => {
    expect(recoveryProblem(coded('RECOVERY_UNKNOWN'), true).text).toStartWith('The answer was lost, so the request may have arrived.')
    expect(recoveryProblem(coded('RECOVERY_UNKNOWN'), true).text).not.toMatch(/nothing|not sent\b(?! twice)/i)
  })
})

test('a recovery file is told from a kit and from anything else before its password', () => {
  expect(isRecoveryFile({ version: 3, crypto: {} })).toBe(true)
  for (const v of [{ chainId: 8453, setup: {}, address: SAFE }, undefined, null, 'x', []]) expect(isRecoveryFile(v)).toBe(false)
})

describe('the attempt this device keeps', () => {
  test('a new passkey waits for its own account, and only a whole one is read back', () => {
    const store = new Map<string, string>()
    const before = globalThis.sessionStorage
    Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } })
    try {
      const p = { credentialId: 'id', x: '0x1', y: '0x2' } as const
      keepPasskey(SAFE, p)
      expect(keptPasskey(SAFE)).toEqual(p)
      expect(keptPasskey('0x1111111111111111111111111111111111111111')).toBeNull()
      store.set([...store.keys()][0]!, '{"credentialId":"id"}')
      expect(keptPasskey(SAFE)).toBeNull()
      keepPasskey(SAFE, null)
      expect(store.size).toBe(0)
    } finally {
      Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: before })
    }
  })
  test('that it ended is kept with it, taken back when it waits again, and never of another one', () => {
    const store = new Map<string, string>()
    const before = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } })
    try {
      const mine = { account: SAFE, attempt: 'one', passkey: { credentialId: 'id', x: '0x1', y: '0x2' } } as const
      saveAttempt(mine)
      const ended: RecoveryProgress = { state: 'ended', startedAt: '', readyAt: null, targets: [{ chainId: 8453, network: 'Base', safe: SAFE, state: 'cancelled', executeAfter: null, waitSeconds: 604_800 }], leftOut: [] }
      expect(endOf(mine)).toBeNull()
      // Not while one network still has it, or may.
      for (const state of ['waiting', 'open', 'sending', 'unsettled'] as const) {
        const p: RecoveryProgress = { ...ended, targets: [ended.targets[0]!, { ...ended.targets[0]!, chainId: 1, state }] }
        keepEnd(mine, p)
        expect([state, savedAttempt(), isEnd(p), isSpent(p)]).toEqual([state, mine, false, false])
      }
      for (const other of [{ account: SAFE, attempt: 'two' }, { account: '0x1111111111111111111111111111111111111111', attempt: 'one' }] as const) {
        keepEnd(other, ended)
        expect(savedAttempt()).toEqual(mine)
      }
      keepEnd(mine, ended)
      expect(savedAttempt()).toEqual({ ...mine, ended: true })
      expect(endOf(mine)).toMatchObject({ state: 'ended', readyAt: null, targets: [] })
      expect(endOf({ account: SAFE, attempt: 'two' })).toBeNull()
      expect(strokeOf(endOf(mine), Date.now())).toEqual([1, 1, 1, 0.07])
      keepEnd(mine, { ...ended, state: 'waiting' })
      expect(savedAttempt()).toEqual(mine)
      // Only what this page wrote counts.
      store.set('mamoru.recovery', JSON.stringify({ ...mine, ended: 'yes' }))
      expect(savedAttempt()).toEqual(mine)
      // Forgotten: nothing comes back with an answer that arrives later.
      forgetAttempt(mine)
      keepEnd(mine, ended)
      expect(savedAttempt()).toBeNull()
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: before })
    }
  })
  test('forgetting one leaves another that was started since', () => {
    const store = new Map<string, string>()
    const before = globalThis.localStorage
    Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) } })
    try {
      saveAttempt({ account: SAFE, attempt: 'two' })
      forgetAttempt({ account: SAFE, attempt: 'one' })
      expect(savedAttempt()?.attempt).toBe('two')
      // What was there before it is put back in its place, and only then.
      const before = { account: SAFE, attempt: 'zero' } as const
      forgetAttempt({ account: SAFE, attempt: 'one' }, before)
      expect(savedAttempt()?.attempt).toBe('two')
      forgetAttempt({ account: SAFE, attempt: 'two' }, before)
      expect(savedAttempt()).toEqual(before)
      forgetAttempt(before)
      expect(savedAttempt()).toBeNull()
    } finally {
      Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: before })
    }
  })
})

describe('the wait', () => {
  const waiting = progressFixture('waiting', NOW)
  test('the day of the wait, from 1 to the last and never past it', () => {
    expect(dayOf(waiting, NOW)).toEqual({ day: 1, days: 14 })
    expect(dayOf(waiting, NOW + 8.5 * DAY)).toEqual({ day: 9, days: 14 })
    expect(dayOf(waiting, NOW + 40 * DAY)).toEqual({ day: 14, days: 14 })
    expect(dayOf(progressFixture('staging', NOW), NOW)).toBeNull()
  })
  test('the stroke starts with ink, grows with the days and is whole only when the new passkey opens the account', () => {
    const at = (d: number) => strokeOf(waiting, NOW + d * DAY)[3]
    expect(at(0)).toBeGreaterThan(0)
    expect(at(7)).toBeGreaterThan(at(1))
    expect(at(30)).toBeLessThan(1)
    for (const s of ['home_ready', 'split', 'bound'] as const) expect(strokeOf(progressFixture(s, NOW), NOW)).toEqual([1, 1, 1, 1])
    for (const s of ['ended', 'taken'] as const) expect(strokeOf(progressFixture(s, NOW), NOW)[3]).toBeLessThan(1)
    expect(strokeOf(progressFixture('dropped', NOW), NOW)).toEqual([1, 1, 0, 0])
  })
  test('what a network says of itself: just cancelled or closed, nobody is told to do it again', () => {
    const [t] = progressFixture('waiting', NOW).targets
    const says = (state: RecoveryTarget['state'], ended: boolean, confirming?: true) => {
      const s = networkSays({ ...t!, state, ...(confirming ? { confirming } : {}) }, ended)
      return s && [s.state, s.text, s.risk]
    }
    expect(says('waiting', false)).toBeNull()
    expect(says('waiting', true)).toEqual(['Still waiting', `Mamoru will not finish it, but from ${dayText(t!.executeAfter!)} anyone can, until a signer cancels it here too.`, true])
    expect(networkSays({ ...t!, state: 'waiting', executeAfter: null }, true)!.text).toBe('Mamoru will not finish it, but after its waiting period anyone can, until a signer cancels it here too.')
    expect(says('open', true)).toEqual([undefined, recoveryCopy.openText, false])
    for (const ended of [true, false]) {
      expect(says('waiting', ended, true)).toEqual(['Cancelled', recoveryCopy.confirmingText, false])
      expect(says('open', ended, true)).toEqual(['Closed', recoveryCopy.confirmingText, false])
    }
    expect(says('left-behind', false)).toEqual([undefined, recoveryCopy.behind(14), true])
    for (const state of ['done', 'cancelled', 'taken', 'sending'] as const) expect(says(state, true)).toBeNull()
    // One that Mamoru does not finish: until it is cancelled, or the attempt is over.
    const held = { ...t!, held: 'home-changed' } as const
    expect([networkSays(held, false), networkSays({ ...held, confirming: true }, false)?.state, networkSays(held, true)?.state]).toEqual([{ state: 'On hold', text: recoveryCopy.heldText(t!.network), risk: true }, 'Cancelled', 'Still waiting'])
    // One that a signer closed, of a recovery that goes on: the same as of one that is over.
    const closed = { ...t!, held: 'closed' } as const
    // 0 is no date, and not the first of January.
    for (const executeAfter of ['0', null]) expect([dated({ executeAfter }), networkSays({ ...closed, executeAfter }, false)?.text]).toEqual([false, recoveryCopy.stillWaitingText(null)])
    expect([networkSays(closed, false), networkSays({ ...closed, confirming: true }, false)?.state]).toEqual([{ state: 'Still waiting', text: recoveryCopy.stillWaitingText(dayText(t!.executeAfter!)), risk: true }, 'Cancelled'])
    // What it says is for who cancelled, and it is not over yet: the page goes on asking.
    expect(isEnd({ ...progressFixture('ended', NOW), targets: [{ ...t!, confirming: true }] })).toBe(false)
  })
  test('the signers that one network will have: who signs, and that no other one does after the wait', () => {
    const said = (of: number, sign: number) => recoveryCopy.ownersWhy(of, sign).replace('The same as your account has on Base, read from Base itself. ', '')
    expect([said(1, 1), said(2, 1), said(2, 2), said(3, 2)]).toEqual([
      'After the wait, only this one signs there.',
      'Any one of them signs alone. After the wait, only these sign there.',
      '2 of them sign together. After the wait, only these sign there.',
      '2 of them sign together. After the wait, only these sign there.',
    ])
  })
  test('one that stays behind: who is asked about it, and why it does, by Mamoru or by nobody', () => {
    const out = { reason: 'not-deployed', hasMoney: false } as const
    expect([out, { ...out, hasMoney: true }, { ...out, unread: true as const }, { ...out, reason: 'no-file' as const }].map(mayHoldMoney)).toEqual([false, true, true, true])
    expect([out, { ...out, unread: true as const }].map(whyBehind)).toEqual(['Your account is not set up there yet.', 'It could not be checked just now.'])
    // Each true of all that it stands for: a file that is on a module that is off, and one that another guardian keeps behind, whoever has to ask.
    expect((['no-file', 'other-guardians', 'unread'] as const).map((reason) => whyBehind({ reason }))).toEqual(['Your recovery file is not active there.', 'Recovery was changed there outside Mamoru.', 'It could not be checked just now.'])
    expect(recoveryProblem(coded('RECOVERY_OTHER_GUARDIANS'), false).text).toBe('The recovery of this account was changed outside Mamoru, so it cannot be started here. Nothing was sent. Contact support.')
    // No node can say that one, whatever it holds: with its own reason.
    const other = { reason: 'another-home', hasMoney: false } as const
    expect([mayHoldMoney(other), whyBehind(other)]).toEqual([true, 'It belongs with another account on Base.'])
  })
  test('the money on what stays behind: known where it was read, and "may" where it was not, or where the account is set up and reads as empty', () => {
    const at = (network: string, reason: LeftOutWhy, hasMoney: boolean, unread = false) => ({ chainId: 1, network, safe: SAFE, reason, hasMoney, ...(hasMoney && !unread && { moneyRead: true as const }) })
    // Of an operator of before, that says `hasMoney` also when it could not read it.
    expect(moneyBehind([{ chainId: 1, network: 'Monad', safe: SAFE, reason: 'no-file', hasMoney: true }])).toBe('You may have money on Monad. This recovery does not reach it.')
    // Nobody checked that one, and Mamoru read nothing there.
    expect(moneyBehind([{ ...at('Nowhere', 'not-deployed', false), unread: true }])).toBe('You may have money on Nowhere. This recovery does not reach it.')
    // Nor what it read, when nobody could check what was said of that Safe.
    expect(moneyBehind([{ ...at('Monad', 'no-file', true), unread: true }])).toBe('You may have money on Monad. This recovery does not reach it.')
    const [known, unread, empty, none] = [at('Monad', 'no-file', true), at('Ethereum', 'not-deployed', true, true), at('Base', 'no-file', false), at('Nowhere', 'not-deployed', false)]
    expect([[known], [unread], [empty], [none], [], [known, unread, empty, none]].map(moneyBehind)).toEqual([
      'You have money on Monad. This recovery does not reach it.',
      'You may have money on Ethereum. This recovery does not reach it.',
      'You may have money on Base. This recovery does not reach it.',
      null,
      null,
      'You have money on Monad, and you may have some on Ethereum and Base. This recovery does not reach it.',
    ])
  })

  test('the networks in a sentence', () => {
    expect(listOf(['Monad'])).toBe('Monad')
    expect(listOf(['Ethereum', 'Monad'])).toBe('Ethereum and Monad')
    expect(listOf(['Base', 'Ethereum', 'Monad'])).toBe('Base, Ethereum and Monad')
  })
  test('no text names a number of days: the wait is the account\'s', () => {
    const texts = Object.values(recoveryCopy).filter((v): v is string => typeof v === 'string')
    for (const t of texts) expect(t).not.toMatch(/\b\d+[- ]day/)
    expect(RECOVERY_CASES).toContain('split')
  })
})
