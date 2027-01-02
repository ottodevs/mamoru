import { describe, expect, test } from 'bun:test'
import type { Address, SessionView } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { accountSecurity, waitingUnread, type AccountSecurity } from '@mamoru/account/security'
import { addOwnerTx, backupOwnerChallenge, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianSetupTx, RECOVERY_MODULE } from '@mamoru/account/guardian'
import { baseRegistry } from '@mamoru/registry'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'
import { getAddress } from 'viem'
import { ApiContext, ApiRequestError } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { recoveryFacts, recoveryOffered, saveBackupTick, SecurityNotice, SecurityPanelBody, securityCopy, securityNoticeText } from '../../src/web/components/account-security.tsx'
import { TopNav } from '../../src/web/components/nav.tsx'
import { SettingsCard } from '../../src/web/components/settings-menu.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { approveAdd, approveCancel, approveFollow, approveNext, checkBackupPrepared, checkCancelPrepared, checkNext, expired, EXPIRED, FOLLOW_PENDING, followOn, NO_CREDENTIAL, nextFor, NOT_CONFIRMED, OTHER_CHANGE, prepareCancel, prepareWalletAdd, sameTx, sendGiven, sendWithRest, type BackupToSign, type FollowAnswer, type Given, type NextToSign, type SignerChange } from '../../src/web/lib/account-security.ts'
import type { GuardianToSign } from '../../src/web/lib/guardian.ts'
import { homeNotice } from '../../src/web/lib/notices.ts'
import { render } from './render.ts'

// otto/mamoru#493, behind the /ops flag account_security: the notice, the panel, Settings > Security, and the checks the
// browser runs on a prepared add before the passkey signs it.

const SAFE = getAddress(FIXTURE_ADDRESS)
const SIGNER = '0x94a4f6affbd8975951142c3999aeab7ecee555c2'
const WALLET = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8')
const FILE = '0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc'

function status(level: 0 | 1 | 2 | 'waiting'): GuardianStatusJson {
  const wallet = level !== 0
  const file = level === 2 || level === 'waiting'
  const owners = wallet ? [WALLET.toLowerCase(), SIGNER] : [SIGNER]
  return {
    state: 'deployed',
    chainId: 8453,
    safe: SAFE.toLowerCase(),
    owners,
    threshold: '1',
    nonce: '7',
    moduleEnabled: file,
    guardians: file ? [FILE] : [],
    guardianThreshold: file ? '1' : '0',
    recoveryNonce: '0',
    request: level === 'waiting' ? { newOwners: [WALLET.toLowerCase()], newThreshold: '1', approvals: '1', executeAfter: '1765000000' } : null,
    methods: { signing: owners.length, recovery: file ? 1 : 0, ok: wallet || file },
    guardiansIndependent: true,
  }
}
const known = (s: AccountSecurity) => {
  if (!s.known) throw new Error('unknown')
  return s
}

function providers(el: ReactElement, qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })) {
  return render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={qc}>{el}</QueryClientProvider>
    </ApiContext.Provider>,
  )
}

describe('the notice above the page', () => {
  const note = (sec: AccountSecurity) => providers(<SecurityNotice sec={known(sec)} onOpen={() => {}} />)
  test('the band of that place, whatever it says: its own kicker, one sentence, one button that opens the panel', () => {
    const { html, text } = note(accountSecurity(status(0), true))
    expect(html).toContain('class="sign-band"')
    expect(html).toContain('data-testid="security-note"')
    expect(html).toContain('data-testid="security-review"')
    expect(text).toBe(`${securityCopy.noteKicker} ${securityCopy.noteUrgent} ${securityCopy.review}`)
  })
  test('what it says per state', () => {
    const held = { ...status('waiting'), heldByOthers: true } as GuardianStatusJson
    expect(note(accountSecurity(status(1), false)).text).toContain(securityCopy.noteSoft)
    expect(note(accountSecurity(status('waiting'), true)).text).toContain(securityCopy.noteWaiting)
    expect(note(accountSecurity(held, true)).text).toContain(securityCopy.noteHeld)
    expect(note(accountSecurity(status(2), false)).text).toContain(securityCopy.noteBackup)
  })
})

describe('one notice at a time (#616)', () => {
  const quiet = { recovery: false, failed: false, over: false, signature: false, elsewhere: false, strategies: false, recoveryOffered: true }
  const at = (sec: AccountSecurity | undefined, o: Partial<Parameters<typeof homeNotice>[0]> = {}) => homeNotice({ sec, ...quiet, ...o })
  const signerOnly = accountSecurity(status(1), true)
  const recoveryOnly = accountSecurity({ ...status(2), owners: [SIGNER], methods: { signing: 1, recovery: 1, ok: true } } as GuardianStatusJson, true)
  test('a recovery that waits, then a signature, then the security, then the strategy, then the backup', () => {
    const all = { recovery: true, signature: true, strategies: true }
    expect(at(accountSecurity(status(0), false), all)).toBe('recovery')
    expect(at(accountSecurity(status(0), false), { ...all, recovery: false })).toBe('signature')
    expect(at(accountSecurity(status(0), false), { strategies: true })).toBe('security')
    expect(at(accountSecurity(status(2), false), { strategies: true })).toBe('strategies')
    expect(at(accountSecurity(status(2), false))).toBe('backup')
    expect(at(accountSecurity(status(2), true))).toBeNull()
  })
  test('#682: what did not go through waits only for a recovery and for signers nobody knows, and for no reading', () => {
    const failed = { failed: true, signature: true, strategies: true }
    for (const sec of [accountSecurity(status(0), false), signerOnly, recoveryOnly, accountSecurity(status(2), false), undefined]) expect(at(sec, failed)).toBe('failed')
    expect(at(accountSecurity(status(0), false), { ...failed, recovery: true })).toBe('recovery')
    expect(at(accountSecurity({ ...status('waiting'), heldByOthers: true } as GuardianStatusJson, true), failed)).toBe('security')
    expect(at(accountSecurity(status('waiting'), true), failed)).toBe('security')
    expect(at(accountSecurity(status(0), false), { failed: true, signature: null, strategies: null })).toBe('failed')
  })
  test('#634: what is not read yet holds back what comes after it, and only that', () => {
    const unread = { signature: null, strategies: null }
    expect(at(accountSecurity(status(0), false), unread)).toBeNull()
    expect(at(accountSecurity(status(0), false), { strategies: null })).toBe('security')
    expect(at(accountSecurity(status(2), false), { strategies: null })).toBeNull()
    // #682: nor is it known yet whether an approval did not go through.
    for (const level of [0, 2] as const) expect(at(accountSecurity(status(level), false), { failed: null })).toBeNull()
    expect(at(accountSecurity(status(0), false), { failed: null, signature: true })).toBe('signature')
    // #692: nor whether the account is over the limit, or has money on another network.
    for (const level of [0, 2] as const) expect([at(accountSecurity(status(level), false), { over: null }), at(accountSecurity(status(level), false), { elsewhere: null })]).toEqual([null, null])
    expect(at(accountSecurity(status(0), false), { over: null, elsewhere: null, signature: true })).toBe('signature')
    expect(at(accountSecurity(status('waiting'), true), { failed: null, signature: true })).toBe('security')
    expect(at(accountSecurity({ ...status(2), foundGuardians: [FILE] } as GuardianStatusJson, true), { failed: null })).toBe('security')
    expect(at(accountSecurity(status(0), false), { signature: true, strategies: null })).toBe('signature')
    expect(at(undefined, { ...unread, recovery: true })).toBe('recovery')
    expect(at(accountSecurity(status('waiting'), true), unread)).toBe('security')
    expect(at(accountSecurity({ ...status(2), foundGuardians: [FILE] } as GuardianStatusJson, true), unread)).toBe('security')
  })
  test('#615: a guardian nobody knows is security first, with a second signer too, and says what it is', () => {
    const s = { ...status(2), foundGuardians: [FILE] } as GuardianStatusJson
    const sec = accountSecurity(s, true)
    expect(sec).toMatchObject({ level: 1, reason: 'unknown-guardian' })
    for (const recoveryOffered of [false, true]) expect(at(sec, { strategies: true, recoveryOffered })).toBe('security')
    expect(at(sec, { signature: true })).toBe('signature')
    if (sec.known) expect(securityNoticeText(sec)).toBe(securityCopy.noteGuardian)
    const alone = accountSecurity({ ...s, owners: [SIGNER], methods: { signing: 1, recovery: 1, ok: true } } as GuardianStatusJson, true)
    expect(alone).toMatchObject({ level: 0, reason: 'unknown-guardian' })
  })
  test('nobody is asked to sign on an account held by others, or while a recovery waits that the alert did not report', () => {
    const all = { signature: true, strategies: true }
    expect(at(accountSecurity({ ...status('waiting'), heldByOthers: true } as GuardianStatusJson, true), all)).toBe('security')
    expect(at(accountSecurity(status('waiting'), true), all)).toBe('security')
  })
  test('the strategy waits until the security is settled, not only out of risk', () => {
    expect(at(signerOnly, { strategies: true })).toBe('security')
    expect(at(recoveryOnly, { strategies: true })).toBe('security')
  })
  test('with a second signer where no recovery can be added, there is nothing left to do: the strategy shows', () => {
    expect(at(signerOnly, { strategies: true, recoveryOffered: false })).toBe('strategies')
    expect(at(recoveryOnly, { strategies: true, recoveryOffered: false })).toBe('security')
  })
  test('owners not read, or no account on chain yet: nothing about security, and no strategy', () => {
    for (const sec of [undefined, accountSecurity({ state: 'not-read', chainId: 8453, safe: SAFE }, true), accountSecurity({ state: 'not-deployed', chainId: 8453, safe: SAFE }, true)]) expect(at(sec, { strategies: true })).toBeNull()
  })
})

describe('the panel', () => {
  type Step = 'passkey' | 'second-signer' | 'recovery-file' | 'passkey-backup'
  const offered = () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.session, { ...fixtureSession, guardianRecovery: true, recoveryAlertBanner: true } satisfies SessionView)
    return qc
  }
  const body = (sec: AccountSecurity, o: { from?: GuardianStatusJson; act?: boolean; step?: Step; qc?: QueryClient; walletConnect?: string } = {}) =>
    providers(<SecurityPanelBody sec={known(sec)} facts={recoveryFacts(o.from)} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={o.act ?? true} wallets={[]} onChanged={() => {}} {...(o.step ? { step: o.step } : {})} {...(o.walletConnect ? { walletConnect: o.walletConnect } : {})} />, o.qc)
  const done = (html: string) => ['passkey', 'second-signer', 'recovery-file', 'passkey-backup'].filter((id) => html.includes(`data-done="true" data-testid="ink-step-${id}"`))

  // otto/mamoru#615: the account's own wait, and Mamoru's Safe as a guardian.
  const TEAM = '0x15d34aaf54267db7d7c367839aaf71a00a2c6a65'
  type Deployed = Extract<GuardianStatusJson, { state: 'deployed' }>
  const withTeam = (s: GuardianStatusJson, on: boolean, over: Partial<Deployed> = {}): GuardianStatusJson => {
    const d = s as Deployed
    return { ...d, ...(on ? { moduleEnabled: true, guardians: [...d.guardians, TEAM], guardianThreshold: '1', methods: { signing: d.owners.length, recovery: d.guardians.length + 1, ok: true } } : {}), team: { offered: !on, address: TEAM, on }, ...over }
  }
  const recovery = (s: GuardianStatusJson) => body(accountSecurity(s, false), { from: s, step: 'recovery-file', qc: offered() })
  test('#615: the recovery step offers the file and, where there is one, the team; each says when it is on', () => {
    const none = recovery(status(1))
    expect(none.html).toContain('data-testid="security-set-up-file"')
    expect(none.html).not.toContain('data-testid="security-team"')
    const both = recovery(withTeam(status(1), false))
    expect(both.html).toContain('data-testid="security-set-up-file"')
    expect(both.html).toContain('data-testid="security-add-team"')
    expect(both.text).toContain(securityCopy.teamSub)
    // The file on: which one it is, and the team still to add.
    const file = recovery(withTeam(status(2), false))
    expect(file.html).toContain('data-testid="security-own-recovery"')
    expect(file.html).not.toContain('data-testid="security-set-up-file"')
    expect(file.html).toContain('data-testid="security-add-team"')
    // The team alone counts as the recovery method, and the file can still be made.
    const team = recovery(withTeam(status(1), true))
    expect(team.html).toContain('data-level="2"')
    expect(team.html).not.toContain('data-testid="security-own-recovery"')
    expect(team.html).toContain('data-testid="security-set-up-file"')
    expect(team.html).not.toContain('data-testid="security-add-team"')
  })
  test('#615: the wait is the one of the account, and no number is said when it was not read', () => {
    expect(recoveryFacts(withTeam(status(2), false, { waitSeconds: 14 * 86_400 })).waitDays).toBe(14)
    expect(recovery(withTeam(status(2), false, { waitSeconds: 14 * 86_400 })).text).toContain(securityCopy.recoverySub(14))
    expect(recovery(withTeam(status(2), false, { waitSeconds: null })).text).toContain(securityCopy.recoverySub(null))
    expect(recoveryFacts(status(1)).waitDays).toBe('new')
  })
  test('#615: a guardian Mamoru did not add is named, does not count, and nothing can be set up beside it', () => {
    const s = { ...(withTeam(status(2), false) as Deployed), team: { offered: false, address: TEAM, on: false }, foundGuardians: [(status(2) as Deployed).guardians[0]!] }
    const { html, text } = recovery(s)
    expect(html).toContain('data-testid="security-found-guardian"')
    expect(text).toContain(securityCopy.found)
    expect(html).not.toContain('data-done="true" data-testid="ink-step-recovery-file"')
    // An operator that still offers the team changes nothing here.
    const still = recovery({ ...s, team: { offered: true, address: TEAM, on: false } }).html
    for (const h of [html, still]) for (const id of ['security-own-recovery', 'security-set-up-file', 'security-use-safe', 'security-add-team']) expect(h).not.toContain(`data-testid="${id}"`)
    // It opens there, though the second signer is missing too.
    const alone = { ...s, owners: [SIGNER], methods: { signing: 1, recovery: 1, ok: true } } as GuardianStatusJson
    expect(body(accountSecurity(alone, false), { from: alone }).html).toContain('data-testid="security-found-guardian"')
    // The backup step promises nothing about a method that cannot be added.
    expect(body(accountSecurity(s, false), { from: s, step: 'passkey-backup' }).text).not.toContain(securityCopy.needRecovery)
    // Named too where nothing can be set up, and beside the owner's own, which is still listed.
    const off = body(accountSecurity(s, false), { from: s, step: 'recovery-file' })
    expect(off.html).toContain('data-testid="security-found-guardian"')
    expect(off.html).not.toContain('data-testid="security-file-off"')
    const both = { ...s, guardians: [...s.guardians, WALLET] }
    const own = recovery(both)
    expect(own.html).toContain('data-testid="security-own-recovery"')
    expect(own.html).toContain('data-testid="security-found-guardian"')
  })
  test('#615: a wait is never said longer than it is', () => {
    const days = (waitSeconds: number) => recoveryFacts(withTeam(status(2), false, { waitSeconds })).waitDays
    expect([days(7 * 86_400), days(6 * 86_400 + 13 * 3600), days(3600)]).toEqual([7, 6, null])
  })
  test('#615: an account not read whole, with a recovery seen on it: the panel is that recovery and its cancel', () => {
    const s = { state: 'not-read', chainId: 8453, safe: SAFE, modulesNotRead: [TEAM], request: { newOwners: [TEAM], newThreshold: '1', approvals: '1', executeAfter: '1900000000', module: RECOVERY_MODULE } } as GuardianStatusJson
    const { html, text } = body(waitingUnread(s)!, { from: s })
    expect(html).toContain('data-testid="security-cancel"')
    expect(text).toContain(securityCopy.waitingNotAll)
    // No step is said to be missing: none was read.
    expect(text + html).not.toContain(`, ${securityCopy.missing.toLowerCase()}`)
    expect(body(waitingUnread({ ...s, modulesNotRead: undefined } as GuardianStatusJson)!, { from: { ...s, modulesNotRead: undefined } as GuardianStatusJson }).text).not.toContain(securityCopy.waitingNotAll)
  })
  test('#615: a module Mamoru does not know: at risk, nothing to sign, and no recovery is called absent', () => {
    const s = { ...status(2), moduleProblem: { code: 'UNKNOWN_MODULE', modules: ['0x1234'] } } as GuardianStatusJson
    const { html, text } = body(accountSecurity(s, true), { from: s })
    expect(html).toContain('data-level="0"')
    expect(text).toContain(securityCopy.why['unknown-module'])
    expect(text).toContain(securityCopy.moduleTitle)
    expect(html).not.toContain('data-testid="security-add-team"')
  })
  test('L0: the level, the four steps, and the first open one with its actions', () => {
    const { html, text } = body(accountSecurity(status(0), false))
    expect(html).toContain('data-level="0"')
    expect(text).toContain(securityCopy.levels[0])
    expect(text).toContain(securityCopy.why['single-method'])
    expect(done(html)).toEqual(['passkey'])
    expect(html).toContain(`aria-label="${securityCopy.signer}, ${securityCopy.missing.toLowerCase()}"`)
    // One step at a time: the second signer, and what it gives.
    expect(html).toContain('data-testid="security-item-second-signer"')
    expect(html).not.toContain('data-testid="security-item-recovery-file"')
    expect(text).toContain(securityCopy.lifts('Basic'))
    // Round 2: a second passkey is offered beside the wallet (off here: no account passkey on this device).
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="security-add-passkey"/)
    // No credential of the account's passkey on this device (none in a test): said, and nothing that signs starts.
    expect(text).toContain(securityCopy.noCredential)
    expect(text).toContain(securityCopy.noWallet)
    expect(html).not.toContain('security-cancel')
  })
  test('#616: each step fills its own segment whatever the order; the level keeps its rule and says what it waits for', () => {
    const ticked = body(accountSecurity(status(0), true))
    expect(done(ticked.html)).toEqual(['passkey', 'passkey-backup'])
    expect(ticked.html).toContain('data-level="0"')
    const backup = body(accountSecurity(status(0), false), { step: 'passkey-backup' })
    expect(backup.text).toContain(securityCopy.early(securityCopy.needEither))
    expect(backup.text).not.toContain('Takes you to')
    expect(body(accountSecurity(status(1), false), { step: 'passkey-backup' }).text).toContain(securityCopy.early(securityCopy.needRecovery))
    const last = body(accountSecurity(status(2), false))
    expect(last.html).toContain('data-testid="security-item-passkey-backup"')
    expect(last.text).toContain(securityCopy.lifts('Fortified'))
  })
  test('the backup is the tick of the owner, with its help', () => {
    const { html } = body(accountSecurity(status(0), false), { step: 'passkey-backup' })
    expect(html).toContain('data-testid="security-backup-tick"')
    expect(html).toContain('data-testid="security-backup-help"')
  })
  test('#512: the recovery is offered only where the session says Mamoru runs it and warns of one; otherwise said so', () => {
    const off = body(accountSecurity(status(0), false), { step: 'recovery-file' })
    expect(off.html).toContain('data-testid="security-file-off"')
    expect(off.text).toContain(securityCopy.fileOff)
    expect(off.text).not.toContain('Takes you to')
    const on = body(accountSecurity(status(0), false), { step: 'recovery-file', qc: offered() })
    // Off without the account passkey; a Safe of people they trust is the advanced way.
    expect(on.html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="security-set-up-file"/)
    expect(on.html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="security-use-safe"/)
    expect(on.text).toContain(securityCopy.advanced)
    expect(on.html).not.toContain('security-file-off')
  })
  test('#512: an account with a Safe on another network is not offered the recovery file (the operator would refuse it)', () => {
    const qc = offered()
    const sleeves = [
      { accountKey: FIXTURE_ACCOUNT_KEY, chainId: 8453, chain: 'Base', address: SAFE },
      { accountKey: `${FIXTURE_ACCOUNT_KEY}-monad`, chainId: 143, chain: 'Monad', address: SAFE },
    ]
    const session = { ...fixtureSession, accountKey: FIXTURE_ACCOUNT_KEY, guardianRecovery: true, recoveryAlertBanner: true, sleeves } satisfies SessionView
    qc.setQueryData(queryKeys.session, session)
    expect(recoveryOffered(session)).toBe(false)
    expect(recoveryOffered({ ...session, sleeves: sleeves.slice(0, 1) })).toBe(true)
    const { html } = body(accountSecurity(status(0), false), { step: 'recovery-file', qc })
    expect(html).toContain('data-testid="security-file-off"')
    for (const id of ['security-set-up-file', 'security-use-safe']) expect(html).not.toContain(id)
  })
  test('L3: the four steps, the seal, no action but the tick', () => {
    const { html, text } = body(accountSecurity(status(2), true))
    expect(text).toContain(securityCopy.levels[3])
    expect(done(html)).toHaveLength(4)
    expect(html).toMatch(/class="ink-seal" data-on="true"/)
    for (const id of ['security-add-passkey', 'security-add-wallet', 'security-set-up-file', 'security-use-safe', 'security-file-off', 'security-cancel']) expect(html).not.toContain(id)
    // The tick stays, checked, so the owner can take it back.
    expect(html).toMatch(/data-testid="security-backup-tick" checked=""/)
    expect(body(accountSecurity(status(2), false)).html).not.toMatch(/class="ink-seal" data-on/)
  })
  test('a recovery that waits: only it, with the cancel; no seal on an account under a recovery', () => {
    const { html, text } = body(accountSecurity(status('waiting'), true))
    expect(html).toContain('data-testid="security-item-recovery-waiting"')
    expect(html).toContain('data-testid="security-cancel"')
    expect(text).toContain(securityCopy.cancelRecovery)
    expect(html).not.toContain('data-testid="security-item-passkey-backup"')
    expect(html).not.toMatch(/class="ink-seal" data-on/)
  })
  test('held by others after a recovery (spec 018 RC-38): says to contact support, and offers nothing else', () => {
    const { html, text } = body(accountSecurity({ ...status('waiting'), heldByOthers: true } as GuardianStatusJson, true))
    expect(text).toContain(securityCopy.why['held-by-others'])
    expect(html).toContain('href="/help"')
    for (const id of ['security-cancel', 'security-add-passkey', 'security-backup-tick']) expect(html).not.toContain(id)
  })
  test('otto/mamoru#593: no injected wallet but a WalletConnect id: "Add a wallet" is offered, no "no browser wallet" line', () => {
    const { html, text } = body(accountSecurity(status(0), false), { walletConnect: '5a7e'.padEnd(32, '0') })
    expect(html).toContain('data-testid="security-add-wallet"')
    expect(text).not.toContain(securityCopy.noWallet)
    // Without one there is nothing to press, and the line says why; the passkey is the way.
    const none = body(accountSecurity(status(0), false))
    expect(none.html).not.toContain('data-testid="security-add-wallet"')
    expect(none.text).toContain(securityCopy.noWallet)
  })
  test('an /ops view: every action off', () => {
    const { html } = body(accountSecurity(status(0), false), { act: false, walletConnect: '5a7e'.padEnd(32, '0') })
    expect(html).toMatch(/disabled=""[^>]*data-testid="security-add-wallet"/)
    expect(html).toMatch(/disabled=""[^>]*data-testid="security-add-passkey"/)
    expect(html).not.toContain('security-no-credential')
    expect(body(accountSecurity(status(0), false), { act: false, step: 'passkey-backup' }).html).toMatch(/disabled=""[^>]*data-testid="security-backup-tick"/)
  })
  test('round 2: a second passkey on the Safe that Mamoru cannot approve with yet: shown as added, not counted, not offered again', () => {
    const st = { ...status(1), unusableOwners: [WALLET.toLowerCase()] }
    const { html, text } = body(accountSecurity(st, false), { walletConnect: '5a7e'.padEnd(32, '0') })
    expect(html).toContain('data-level="0"')
    expect(html).toContain('data-testid="security-passkey-pending"')
    expect(text).toContain(securityCopy.passkeyPendingState)
    expect(html).not.toContain('security-add-passkey')
    expect(html).toContain('data-testid="security-add-wallet"')
  })
  test('a Safe that needs 2 signatures is never offered an add (it would lower the threshold to 1)', () => {
    const s2 = { ...status(0), threshold: '2', methods: { signing: 2, recovery: 0, ok: false } }
    const { html, text } = body(accountSecurity(s2, false), { step: 'second-signer' })
    expect(html).toContain('data-testid="security-threshold-off"')
    expect(text).toContain(securityCopy.thresholdOff)
    expect(html).not.toContain('security-add-wallet')
  })
  test('#636: with a second signer on, another one is offered and the level says it stays the same', () => {
    const { html, text } = body(accountSecurity(status(1), false), { step: 'second-signer' })
    expect(done(html)).toContain('second-signer')
    expect(text).toContain(securityCopy.signerMore)
    for (const id of ['security-add-passkey', 'security-another-signer']) expect(html).toContain(`data-testid="${id}"`)
    // One more owner moves no level, with a recovery method or without.
    const more = (s: GuardianStatusJson) => ({ ...s, owners: [`0x${'77'.repeat(20)}`, ...(s as Deployed).owners] }) as GuardianStatusJson
    for (const l of [1, 2] as const) expect(known(accountSecurity(more(status(l)), false)).level).toBe(known(accountSecurity(status(l), false)).level)
  })
})

async function nav(session: SessionView) {
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  qc.setQueryData(queryKeys.config, fixtureConfig)
  qc.setQueryData(queryKeys.session, session)
  const router = createRouter({ routeTree: createRootRoute({ component: () => <TopNav /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
  await router.load()
  return providers(<RouterProvider router={router} />, qc)
}

describe('flag on and off', () => {
  test('off: the top bar has no security panel, and is the same markup as without the field', async () => {
    const off = await nav({ ...fixtureSession, settingsMenu: true })
    expect(off.html).not.toContain('security')
    expect((await nav({ ...fixtureSession, settingsMenu: true, accountSecurity: false })).html).toBe(off.html)
  })
  test('on: the panel is mounted (closed) in the top bar', async () => {
    const { html } = await nav({ ...fixtureSession, settingsMenu: true, accountSecurity: true, address: SAFE })
    expect(html).toContain('<dialog')
  })
  test('Settings: a Security entry only with the flag', async () => {
    const card = async (security?: { address: `0x${string}` | undefined; passkeyBackup: boolean }, st: GuardianStatusJson = status(0)) => {
      const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
      qc.setQueryData(queryKeys.guardianStatus(FIXTURE_ACCOUNT_KEY), st)
      const router = createRouter({ routeTree: createRootRoute({ component: () => <SettingsCard id="s" accountKey={FIXTURE_ACCOUNT_KEY} canLock onClose={() => {}} {...(security ? { security } : {})} /> }), history: createMemoryHistory({ initialEntries: ['/'] }) })
      await router.load()
      return providers(<RouterProvider router={router} />, qc)
    }
    const off = await card()
    expect(off.html).not.toContain('settings-security')
    const on = await card({ address: SAFE, passkeyBackup: false })
    expect(on.html).toContain('data-testid="settings-security-section"')
    expect(on.html).toContain('data-testid="settings-security"')
    expect(on.text).toContain(securityCopy.levels[0])
    // A status of another chain or another Safe, or a session without its address: no level at all.
    for (const [addr, st] of [[SAFE, { ...status(0), chainId: 143 }], [WALLET, status(0)], [undefined, status(0)]] as const) {
      expect((await card({ address: addr, passkeyBackup: false }, st)).html).not.toContain('security-gauge')
    }
  })
})

describe('a prepared add, checked in the browser before the passkey signs', () => {
  const tx = addOwnerTx(SAFE, WALLET, 7n)
  const prepared = (over: Partial<BackupToSign> = {}): BackupToSign => ({
    prepareId: 'p',
    safe: SAFE,
    chainId: 8453,
    safeTxHash: safeTxHashOf(SAFE, 8453, tx),
    tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' },
    backup: WALLET,
    owners: [getAddress(SIGNER)],
    expectedOwners: [WALLET, getAddress(SIGNER)],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...over,
  })
  test('exactly the add of this backup on this Safe on Base', () => {
    expect(() => checkBackupPrepared(prepared(), SAFE, WALLET)).not.toThrow()
  })
  test('anything else is refused, nothing signed', () => {
    const other = getAddress(`0x${'12'.repeat(20)}`)
    const otherTx = addOwnerTx(SAFE, other, 7n)
    const cases: BackupToSign[] = [
      prepared({ chainId: 143 }),
      prepared({ safe: other }),
      prepared({ backup: other }),
      prepared({ tx: { to: otherTx.to, value: '0', data: otherTx.data, operation: 0, nonce: '7' }, safeTxHash: safeTxHashOf(SAFE, 8453, otherTx) }),
      prepared({ safeTxHash: `0x${'00'.repeat(32)}` }),
      prepared({ tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '8' } }),
      prepared({ expectedOwners: [getAddress(SIGNER), WALLET] }),
      prepared({ tx: { ...prepared().tx, operation: 1 as 0 } }),
    ]
    for (const p of cases) expect(() => checkBackupPrepared(p, SAFE, WALLET)).toThrow(NOT_CONFIRMED)
    expect(() => checkBackupPrepared(prepared(), SAFE, other)).toThrow(NOT_CONFIRMED)
  })
  test('a cancel prepare is checked to be the cancel alone', async () => {
    const c = cancelRecoveryTx(7n, RECOVERY_MODULE)
    const shown = { module: RECOVERY_MODULE }
    const ok: GuardianToSign = { prepareId: 'c', action: 'cancel', safe: SAFE, chainId: 8453, safeTxHash: safeTxHashOf(SAFE, 8453, c), tx: { to: c.to, value: '0', data: c.data, operation: c.operation, nonce: '7' }, expiresAt: new Date(Date.now() + 60_000).toISOString() }
    expect(await prepareCancel({ guardianCancelPrepare: async () => ok }, FIXTURE_ACCOUNT_KEY, SAFE, shown)).toEqual({ module: RECOVERY_MODULE, prepared: ok })
    // The one on screen: its module and its end. A prepare that ends at another time is of a recovery the owner was not shown.
    const due = '1900000000'
    expect((await prepareCancel({ guardianCancelPrepare: async () => ({ ...ok, executeAfter: due }) }, FIXTURE_ACCOUNT_KEY, SAFE, { ...shown, due })).module).toBe(RECOVERY_MODULE)
    await expect(prepareCancel({ guardianCancelPrepare: async () => ({ ...ok, executeAfter: '1900000001' }) }, FIXTURE_ACCOUNT_KEY, SAFE, { ...shown, due })).rejects.toThrow(NOT_CONFIRMED)
    // It says no end, and the status named the module: it may be a later recovery there. From an operator that knew one module, it is as before.
    await expect(prepareCancel({ guardianCancelPrepare: async () => ok }, FIXTURE_ACCOUNT_KEY, SAFE, { ...shown, due })).rejects.toThrow(NOT_CONFIRMED)
    expect((await prepareCancel({ guardianCancelPrepare: async () => ok }, FIXTURE_ACCOUNT_KEY, SAFE, { module: undefined, due })).module).toBe(RECOVERY_MODULE)
    const add: GuardianToSign = { ...ok, tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' }, safeTxHash: safeTxHashOf(SAFE, 8453, tx) }
    await expect(prepareCancel({ guardianCancelPrepare: async () => add }, FIXTURE_ACCOUNT_KEY, SAFE, shown)).rejects.toThrow(NOT_CONFIRMED)
    // A valid guardian setup (enable the module, add a guardian), honestly hashed, sent as the answer to a cancel prepare:
    // refused whether it says 'setup' or poses as 'cancel'.
    const g = guardianSetupTx(SAFE, getAddress(FILE), 7n, { registry: baseRegistry })
    const setup: GuardianToSign = { ...ok, action: 'setup', guardian: getAddress(FILE), tx: { to: g.to, value: '0', data: g.data, operation: g.operation, nonce: '7' }, safeTxHash: safeTxHashOf(SAFE, 8453, g) }
    for (const p of [setup, { ...setup, action: 'cancel' as const }]) {
      await expect(prepareCancel({ guardianCancelPrepare: async () => p }, FIXTURE_ACCOUNT_KEY, SAFE, shown)).rejects.toThrow(NOT_CONFIRMED)
    }
    // The cancel itself, but labelled otherwise, on another chain or Safe, with another hash, or as a delegatecall.
    for (const p of [{ ...ok, action: 'setup' as const }, { ...ok, chainId: 143 }, { ...ok, safe: WALLET }, { ...ok, safeTxHash: `0x${'00'.repeat(32)}` as `0x${string}` }, { ...ok, tx: { ...ok.tx, operation: 1 as const } }]) {
      expect(() => checkCancelPrepared(p, SAFE, RECOVERY_MODULE)).toThrow(NOT_CONFIRMED)
    }
    // approveCancel checks again and refuses without the account's credential before any prompt.
    await expect(approveCancel({ guardianCancel: async () => ({ state: 'done', status: status(0) }) }, FIXTURE_ACCOUNT_KEY, SAFE, { module: RECOVERY_MODULE, prepared: setup }, 'cred')).rejects.toThrow(NOT_CONFIRMED)
    await expect(approveCancel({ guardianCancel: async () => ({ state: 'done', status: status(0) }) }, FIXTURE_ACCOUNT_KEY, SAFE, { module: RECOVERY_MODULE, prepared: ok }, undefined)).rejects.toThrow(NO_CREDENTIAL)
  })
  test('#508: the add on Monad and on Ethereum is checked for that chain and Safe before the passkey is asked; in-sync networks are skipped', async () => {
    const MONAD_SAFE = getAddress(`0x5a7e${'66'.repeat(18)}`)
    const on = (safe: typeof SAFE, chainId: number): BackupToSign => {
      const t = addOwnerTx(safe, WALLET, 7n)
      return prepared({ safe, chainId, tx: { to: t.to, value: '0', data: t.data, operation: 0, nonce: '7' }, safeTxHash: safeTxHashOf(safe, chainId, t) })
    }
    const ask = (a: FollowAnswer, want: SignerChange = { op: 'add', owner: WALLET.toLowerCase() }, chainId = a.chainId) => followOn({ backupOwnerFollow: async () => a }, FIXTURE_ACCOUNT_KEY, SAFE, chainId, want)
    const sign = (chainId: number, prepared: BackupToSign): FollowAnswer => ({ state: 'sign', chainId, network: chainId === 1 ? 'Ethereum' : 'Monad', prepared })
    const monad = await ask(sign(143, on(MONAD_SAFE, 143)))
    expect(monad).toMatchObject({ state: 'sign', follow: { chainId: 143, network: 'Monad' } })
    expect(await ask(sign(1, on(SAFE, 1)))).toMatchObject({ state: 'sign', follow: { chainId: 1, network: 'Ethereum' } })
    expect(await ask({ state: 'none', chainId: 1 })).toEqual({ state: 'none' })
    // an add sent on a network and not run yet: said so, nothing to approve
    await expect(ask({ state: 'pending', chainId: 143 })).rejects.toThrow(FOLLOW_PENDING)
    // a Base hash offered as Monad's, an Ethereum Safe that is not the home's address, a chain that does not match the question
    await expect(ask(sign(143, { ...on(MONAD_SAFE, 143), safeTxHash: on(MONAD_SAFE, 8453).safeTxHash }))).rejects.toThrow(NOT_CONFIRMED)
    await expect(ask(sign(1, on(MONAD_SAFE, 1)))).rejects.toThrow(NOT_CONFIRMED)
    await expect(ask(sign(1, on(MONAD_SAFE, 1)), undefined, 143)).rejects.toThrow(NOT_CONFIRMED)
    let sent = 0
    const submit = { backupOwnerFollowSubmit: async () => (sent++, { state: 'done' as const, chainId: 143, safe: MONAD_SAFE, backup: WALLET, owners: [] }) }
    const { follow } = monad as Extract<typeof monad, { state: 'sign' }>
    const approve = (f: typeof follow, want: SignerChange, credential?: string) => approveFollow(submit, FIXTURE_ACCOUNT_KEY, SAFE, f, want, credential)
    const add = { op: 'add', owner: WALLET } as const
    await expect(approve(follow, add)).rejects.toThrow(NO_CREDENTIAL)
    await expect(approve({ ...follow, chainId: 1 }, add, 'cred')).rejects.toThrow(NOT_CONFIRMED)

    // otto/mamoru#675: the change that is on the screen, and no other that the account may need by now.
    const OTHER = getAddress(`0x5a7e${'77'.repeat(18)}`)
    for (const want of [{ op: 'add', owner: OTHER }, { op: 'remove', owner: WALLET }] as const) {
      await expect(ask(sign(143, on(MONAD_SAFE, 143)), want)).rejects.toThrow(OTHER_CHANGE)
      // Again right before the prompt.
      await expect(approve(follow, want, 'cred')).rejects.toThrow(OTHER_CHANGE)
    }
    // Done is what its owners say of that signer.
    const holds = (owners: Address[], want?: SignerChange) => ask({ state: 'in-sync', chainId: 143, owners }, want)
    expect(await holds([SAFE, WALLET])).toEqual({ state: 'done' })
    expect(await holds([SAFE], { op: 'remove', owner: WALLET })).toEqual({ state: 'done' })
    await expect(holds([SAFE])).rejects.toThrow(OTHER_CHANGE)
    await expect(holds([SAFE, WALLET], { op: 'remove', owner: WALLET })).rejects.toThrow(OTHER_CHANGE)
    expect(sent).toBe(0)
  })

  test('#676: what is approved together with Base is the change on screen, one for each other network, checked when it comes and before each prompt', async () => {
    const MONAD_SAFE = getAddress(`0x5a7e${'66'.repeat(18)}`)
    const OTHER = getAddress(`0x5a7e${'77'.repeat(18)}`)
    const next = (chainId: number, safe = chainId === 1 ? SAFE : MONAD_SAFE, who = WALLET, more: Partial<BackupToSign> = {}): NextToSign => {
      const t = addOwnerTx(safe, who, 7n)
      const { prepareId: _, ...p } = prepared({ safe, chainId, backup: who, expectedOwners: [who, ...prepared().owners], tx: { to: t.to, value: '0', data: t.data, operation: 0, nonce: '7' }, safeTxHash: safeTxHashOf(safe, chainId, t), ...more })
      return { chainId, network: 'x', prepared: p }
    }
    const add = { op: 'add', owner: WALLET } as const
    const check = (...n: NextToSign[]) => () => checkNext(prepared({ next: n }), SAFE, add)
    expect(check(next(143), next(1))).not.toThrow()
    expect(() => checkNext(prepared(), SAFE, add)).not.toThrow()
    // One network twice, Base or an unknown one, a Safe on Ethereum that is not the home's address, a hash of another chain.
    for (const bad of [[next(143), next(143)], [next(8453, SAFE)], [next(10)], [next(1, MONAD_SAFE)], [next(143, MONAD_SAFE, WALLET, { safeTxHash: next(1).prepared.safeTxHash })]]) expect(check(...bad)).toThrow(NOT_CONFIRMED)
    // Another signer, or the other operation.
    expect(check(next(143, MONAD_SAFE, OTHER))).toThrow(OTHER_CHANGE)
    expect(() => checkNext(prepared({ next: [next(143)] }), SAFE, { op: 'remove', owner: WALLET })).toThrow(OTHER_CHANGE)
    await expect(approveNext(SAFE, next(143, MONAD_SAFE, OTHER), add, 'cred')).rejects.toThrow(OTHER_CHANGE)
    await expect(approveNext(SAFE, next(143), add, undefined)).rejects.toThrow(NO_CREDENTIAL)
    await expect(approveNext(SAFE, next(143, MONAD_SAFE, WALLET, { expiresAt: new Date(Date.now() - 1).toISOString() }), add, 'cred')).rejects.toThrow(EXPIRED)
    // Only those that the passkey of Base's approval can approve too.
    const can = (ids?: string[]) => nextFor(prepared({ next: [next(143, MONAD_SAFE, WALLET, ids ? { credentialIds: ids } : {}), next(1)] }), 'a').map((n) => n.chainId)
    expect([can(), can(['b', 'a']), can(['b'])]).toEqual([[143, 1], [143, 1], [1]])

    // The add as it comes from the Worker: with another signer for another network, it never gets to a button.
    const wallet = { request: async ({ method }: { method: string }) => (method === 'eth_requestAccounts' ? [WALLET] : '0x00') } as never
    const issued = { nonce: 'n0n0n0n0', issuedAt: '2026-12-31T00:00:00.000Z' }
    const comes = (...n: NextToSign[]) => prepareWalletAdd({ backupOwnerChallenge: async () => ({ ...issued, expiresAt: '', backup: WALLET, message: backupOwnerChallenge({ account: SAFE, backup: WALLET, ...issued }) }), backupOwnerPrepare: async () => prepared({ next: n }) }, FIXTURE_ACCOUNT_KEY, SAFE, wallet)
    expect((await comes(next(143))).prepared.next).toHaveLength(1)
    await expect(comes(next(143, MONAD_SAFE, OTHER))).rejects.toThrow(OTHER_CHANGE)

    // Sent once, after the last prompt, with nothing in it that is this browser's own.
    const given: Given = { chainId: 143, safeTxHash: next(143).prepared.safeTxHash, authenticatorData: 'AA', clientDataJSON: 'BB', signature: 'CC', credentialId: 'a' }
    const base = { prepareId: 'p1', authenticatorData: 'A', clientDataJSON: 'B', signature: 'C' }
    const order: unknown[] = []
    await sendWithRest(base, async (b) => void order.push(b), () => order.push('signed'), async (by) => (order.push(['rest', by.prepareId]), [given]))
    expect(order).toEqual([['rest', 'p1'], 'signed', { ...base, next: [{ chainId: 143, authenticatorData: 'AA', clientDataJSON: 'BB', signature: 'CC', credentialId: 'a' }] }])
    const alone: unknown[] = []
    await sendWithRest(base, async (b) => void alone.push(b), undefined, async () => [])
    expect(alone).toEqual([base])
    // Used later only for the same transaction, under the prepare of then.
    const follow = { chainId: 143, network: 'Monad', prepared: { ...next(143).prepared, prepareId: 'p9' } }
    expect([sameTx(given, follow), sameTx(given, { ...follow, chainId: 1 }), sameTx({ ...given, safeTxHash: `0x${'00'.repeat(32)}` }, follow)]).toEqual([true, false, false])
    let body: unknown
    await sendGiven({ backupOwnerFollowSubmit: async (_, b) => ((body = b), { state: 'pending' as const, chainId: 143 }) }, FIXTURE_ACCOUNT_KEY, follow, given)
    expect(body).toEqual({ chainId: 143, prepareId: 'p9', authenticatorData: 'AA', clientDataJSON: 'BB', signature: 'CC', credentialId: 'a' })
  })

  test('approving an add: never without the account credential, never past an expiry, never on an unreadable expiry', async () => {
    let sent = 0
    const api = { backupOwner: async () => (sent++, { state: 'done' as const, chainId: 8453, safe: SAFE, backup: WALLET, owners: [] }) }
    const ready = { kind: 'wallet' as const, backup: WALLET, prepared: prepared() }
    await expect(approveAdd(api, FIXTURE_ACCOUNT_KEY, SAFE, ready, undefined)).rejects.toThrow(NO_CREDENTIAL)
    await expect(approveAdd(api, FIXTURE_ACCOUNT_KEY, SAFE, { ...ready, prepared: prepared({ expiresAt: 'not a date' }) }, 'cred')).rejects.toThrow(EXPIRED)
    await expect(approveAdd(api, FIXTURE_ACCOUNT_KEY, SAFE, { ...ready, prepared: prepared({ expiresAt: new Date(Date.now() - 1).toISOString() }) }, 'cred')).rejects.toThrow(EXPIRED)
    await expect(approveAdd(api, FIXTURE_ACCOUNT_KEY, SAFE, { ...ready, prepared: prepared({ safeTxHash: `0x${'00'.repeat(32)}` }) }, 'cred')).rejects.toThrow(NOT_CONFIRMED)
    expect(sent).toBe(0)
    expect([expired('x'), expired(''), expired(new Date(Date.now() + 60_000).toISOString())]).toEqual([true, true, false])
  })
})

describe('round 2: passkey backup help and the passkey dialog', () => {
  test('the platform from the user agent leads the help; none detected, password managers lead; every line stays', async () => {
    const { platformOf, platformOrder } = await import('../../src/web/components/passkey-backup-help.tsx')
    expect(platformOf('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X)')).toBe('apple')
    expect(platformOf('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)')).toBe('apple')
    expect(platformOf('Mozilla/5.0 (Linux; Android 15; Pixel 9)')).toBe('google')
    expect(platformOf('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows')
    expect(platformOf('Mozilla/5.0 (X11; Linux x86_64)')).toBeNull()
    expect(platformOrder('windows')).toEqual(['windows', 'apple', 'google', 'manager'])
    expect(platformOrder(null)).toEqual(['manager', 'apple', 'google', 'windows'])
  })
  test('a closed prompt and a failed one are passkey problems; anything else is not', async () => {
    const { passkeyProblemOf } = await import('../../src/web/components/passkey-problem.tsx')
    expect(passkeyProblemOf(new DOMException('x', 'NotAllowedError'))).toEqual({ kind: 'cancelled' })
    expect(passkeyProblemOf(new DOMException('x', 'AbortError'))).toEqual({ kind: 'cancelled' })
    expect(passkeyProblemOf(new DOMException('bad', 'InvalidStateError'))).toEqual({ kind: 'failed', message: 'bad' })
    expect(passkeyProblemOf(new Error('Mamoru did not answer.'))).toBeNull()
  })
})

describe('round 2: a new passkey stays on this device until the Worker records it', () => {
  type Second = { credentialId: string; x: `0x${string}`; y: `0x${string}`; proxy: `0x${string}` }
  const PENDING = 'mamoru.secondPasskey.pending.'
  const ACCOUNT = '11111111-1111-4111-8111-111111111111'
  /** A browser with storage and an authenticator that makes a new P-256 passkey per call: what two tabs of one browser share. */
  const browser = async (run: (m: typeof import('../../src/web/lib/account-security.ts'), store: Map<string, string>) => Promise<void>) => {
    const store = new Map<string, string>()
    const ls = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
      key: (i: number) => [...store.keys()][i] ?? null,
      get length() {
        return store.size
      },
    }
    let made = 0
    const create = async () => {
      const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
      const spki = await crypto.subtle.exportKey('spki', pair.publicKey)
      return { rawId: new Uint8Array(16).fill(++made).buffer, response: { getPublicKeyAlgorithm: () => -7, getPublicKey: () => spki, clientDataJSON: new ArrayBuffer(4), getAuthenticatorData: () => new ArrayBuffer(4), getTransports: () => [] } }
    }
    const fakes: Record<string, unknown> = { localStorage: ls, navigator: { credentials: { create } }, PublicKeyCredential: class {}, location: { hostname: 'app.mamoru.lol' } }
    const before = Object.keys(fakes).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const)
    for (const [k, value] of Object.entries(fakes)) Object.defineProperty(globalThis, k, { value, configurable: true, writable: true })
    try {
      await run(await import('../../src/web/lib/account-security.ts'), store)
    } finally {
      for (const [k, d] of before) {
        if (d) Object.defineProperty(globalThis, k, d)
        else delete (globalThis as Record<string, unknown>)[k]
      }
    }
  }
  const issues = { backupOwnerChallenge: (_k: string, b: { address: `0x${string}` }) => Promise.resolve({ backup: b.address, message: 'm', nonce: 'n', issuedAt: '2026-12-23T00:00:00Z', expiresAt: '2026-12-23T00:05:00Z' }) } as never
  const refuses = { backupOwnerChallenge: () => Promise.reject(new Error('refused')) } as never
  const records = { recordSecondPasskey: () => Promise.resolve({ ok: true as const, proxy: SAFE }) }

  test('kept from its challenge, dropped only after the record succeeds', () =>
    browser(async (m) => {
      const { second } = await m.createSecondPasskey(issues, ACCOUNT, SAFE)
      const kept: Second = { credentialId: second.credentialId, x: second.x, y: second.y, proxy: second.owner.address }
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([kept])
      // A failed record keeps it.
      await expect(m.recordSecondPasskey({ recordSecondPasskey: () => Promise.reject(new Error('D1 down')) }, ACCOUNT, kept)).rejects.toThrow('D1 down')
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([kept])
      await m.recordSecondPasskey(records, ACCOUNT, kept)
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([])
    }))

  test('#636: a passkey whose add was refused keeps its key and takes a new challenge', () =>
    browser(async (m) => {
      const created = await m.createSecondPasskey(issues, ACCOUNT, SAFE)
      let asked: unknown
      const again = await m.challengeAgain({ backupOwnerChallenge: (_k: string, b: { address: `0x${string}` }) => ((asked = b), Promise.resolve({ ...created.issued, nonce: 'n2' })) } as never, ACCOUNT, created.second)
      expect(asked).toEqual({ address: created.second.owner.address, kind: 'passkey' })
      expect(again).toEqual({ second: created.second, issued: { ...created.issued, nonce: 'n2' } })
      // A challenge for another address is not taken.
      await expect(m.challengeAgain({ backupOwnerChallenge: () => Promise.resolve({ ...created.issued, backup: SAFE }) } as never, ACCOUNT, created.second)).rejects.toThrow('confirm')
    }))

  test('#592: another tab that creates a passkey, refused or recorded, leaves the first one to finish', () =>
    browser(async (m) => {
      const a = (await m.createSecondPasskey(issues, ACCOUNT, SAFE)).second
      await expect(m.createSecondPasskey(refuses, ACCOUNT, SAFE)).rejects.toThrow('refused')
      const first: Second = { credentialId: a.credentialId, x: a.x, y: a.y, proxy: a.owner.address }
      // The refused one can never be added, so it is not kept.
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([first])
      const c = (await m.createSecondPasskey(issues, ACCOUNT, SAFE)).second
      expect(m.pendingPasskeys(ACCOUNT)).toHaveLength(2)
      await m.recordSecondPasskey(records, ACCOUNT, c)
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([first])
      // Another account, and the same owner's account on another network, see none of them.
      for (const other of ['22222222-2222-4222-8222-222222222222', `${ACCOUNT}@143`]) expect(m.pendingPasskeys(other)).toEqual([])
    }))

  test('#592: the single entry kept before this change is still offered, and dropped once recorded', () =>
    browser(async (m, store) => {
      const old: Second = { credentialId: 'Y3JlZGVudGlhbC0wMDAx', x: `0x${'11'.repeat(32)}`, y: `0x${'22'.repeat(32)}`, proxy: '0x5a7e00000000000000000000000000000000aaaa' }
      store.set(PENDING + ACCOUNT, JSON.stringify(old))
      store.set(`${PENDING}${ACCOUNT}.0xbad`, '{not json')
      const b = (await m.createSecondPasskey(issues, ACCOUNT, SAFE)).second
      expect(m.pendingPasskeys(ACCOUNT)).toContainEqual(old)
      await m.recordSecondPasskey(records, ACCOUNT, b)
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([old])
      await m.recordSecondPasskey(records, ACCOUNT, old)
      expect(m.pendingPasskeys(ACCOUNT)).toEqual([])
    }))

  test('#592: the panel offers the one on the Safe and pins the passkey it opened on', async () => {
    // Both happen after the first paint, which a static render never reaches: the wiring is pinned at its source.
    const src = await Bun.file(new URL('../../src/web/components/account-security.tsx', import.meta.url)).text()
    expect(src).toContain('mod?.pendingPasskeys(accountKey).find((p) => sec.unusableOwners.includes(p.proxy.toLowerCase()))')
    expect(src).toContain('shownPasskey.current ??= session?.passkeyRef')
    expect(src).toContain('saveBackupTick(api, accountKey, done, shownPasskey.current,')
  })
})

describe('#592: the backup tick is about the passkey the panel showed', () => {
  /** The Worker's rule, with the account's passkey as it is now. */
  const worker = (now: { ref: string }) => {
    const ticked: string[] = []
    return {
      ticked,
      setPasskeyBackup: (_k: string, done: boolean, passkey: string | undefined) => {
        if (done && passkey !== now.ref) return Promise.reject(new ApiRequestError(409, { error: 'x', code: 'PASSKEY_CHANGED' }))
        if (done) ticked.push(now.ref)
        return Promise.resolve({ done })
      },
    }
  }
  test('a recovery in another tab, with the session already read again here: refused and said; only the next tick is about the new one', async () => {
    const now = { ref: 'a' }
    const api = worker(now)
    const refresh = () => Promise.resolve(now.ref)
    now.ref = 'b'
    const first = await saveBackupTick(api, FIXTURE_ACCOUNT_KEY, true, 'a', refresh)
    expect(first).toEqual({ shown: 'b', error: securityCopy.backupPasskeyChanged })
    expect(api.ticked).toEqual([])
    expect(await saveBackupTick(api, FIXTURE_ACCOUNT_KEY, true, first.shown, refresh)).toEqual({ shown: 'b', error: null })
    expect(api.ticked).toEqual(['b'])
  })
  test('the same passkey: saved, and the session read again; a session that cannot be read keeps the name it had', async () => {
    let read = 0
    const api = worker({ ref: 'a' })
    expect(await saveBackupTick(api, FIXTURE_ACCOUNT_KEY, true, 'a', () => Promise.resolve(String(++read)))).toEqual({ shown: 'a', error: null })
    expect(read).toBe(1)
    expect(await saveBackupTick(worker({ ref: 'b' }), FIXTURE_ACCOUNT_KEY, true, 'a', () => Promise.resolve(undefined))).toEqual({ shown: 'a', error: securityCopy.backupPasskeyChanged })
  })
  test('any other failure is not a passkey change', async () => {
    const down = { setPasskeyBackup: () => Promise.reject(new Error('down')) }
    expect(await saveBackupTick(down, FIXTURE_ACCOUNT_KEY, true, 'a', () => Promise.resolve('b'))).toEqual({ shown: 'a', error: securityCopy.backupFailed })
  })
  test('no tick before the session names the passkey', () => {
    const panel = (session: SessionView) => {
      const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
      qc.setQueryData(queryKeys.session, session)
      return providers(<SecurityPanelBody sec={known(accountSecurity(status(0), false))} facts={recoveryFacts(status(0))} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={true} wallets={[]} step="passkey-backup" onChanged={() => {}} />, qc).html
    }
    const off = /<input[^>]*disabled=""[^>]*data-testid="security-backup-tick"/
    expect(panel({ ...fixtureSession })).toMatch(off)
    expect(panel({ ...fixtureSession, passkeyRef: 'a' })).not.toMatch(off)
  })
})
