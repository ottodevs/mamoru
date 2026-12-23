import { describe, expect, test } from 'bun:test'
import type { SessionView } from '@mamoru/domain'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { accountSecurity, type AccountSecurity } from '@mamoru/account/security'
import { addOwnerTx, safeTxHashOf } from '@mamoru/account/backup-owner'
import { cancelRecoveryTx, guardianSetupTx } from '@mamoru/account/guardian'
import { baseRegistry } from '@mamoru/registry'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router'
import type { ReactElement } from 'react'
import { getAddress } from 'viem'
import { ApiContext, ApiRequestError } from '../../src/web/api/client.ts'
import { queryKeys } from '../../src/web/api/queries.ts'
import { saveBackupTick, SecurityNotice, SecurityPanelBody, securityCopy } from '../../src/web/components/account-security.tsx'
import { TopNav } from '../../src/web/components/nav.tsx'
import { SettingsCard } from '../../src/web/components/settings-menu.tsx'
import { fixtureClient, fixtureConfig, fixtureSession } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { approveAdd, approveCancel, approveFollow, checkBackupPrepared, checkCancelPrepared, expired, EXPIRED, FOLLOW_PENDING, nextFollow, NO_CREDENTIAL, NOT_CONFIRMED, prepareCancel, type BackupToSign, type FollowAnswer } from '../../src/web/lib/account-security.ts'
import type { GuardianToSign } from '../../src/web/lib/guardian.ts'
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

describe('the frame note', () => {
  test('L0: urgent, says the account has one way to sign, opens the panel', () => {
    const { html, text } = providers(<SecurityNotice sec={accountSecurity(status(0), true)} onOpen={() => {}} />)
    expect(html).toContain('data-notice="urgent"')
    expect(text).toContain(securityCopy.noteUrgentKicker)
    expect(text).toContain(securityCopy.noteUrgent)
    expect(html).toContain('data-testid="security-review"')
  })
  test('L1: the softer note', () => {
    const { html, text } = providers(<SecurityNotice sec={accountSecurity(status(1), false)} onOpen={() => {}} />)
    expect(html).toContain('data-notice="soft"')
    expect(text).toContain(securityCopy.noteSoft)
  })
  test('a recovery that waits: urgent, and says so', () => {
    const { text } = providers(<SecurityNotice sec={accountSecurity(status('waiting'), true)} onOpen={() => {}} />)
    expect(text).toContain(securityCopy.noteWaiting)
  })
  test('held by others after a recovery (spec 018 RC-38): urgent, and says to contact support, in the panel too', () => {
    const held = accountSecurity({ ...status('waiting'), heldByOthers: true } as GuardianStatusJson, true)
    const { html, text } = providers(<SecurityNotice sec={held} onOpen={() => {}} />)
    expect(html).toContain('data-notice="urgent"')
    expect(text).toContain(securityCopy.noteHeld)
    expect(text).not.toContain(securityCopy.noteWaiting)
    const panel = providers(<SecurityPanelBody sec={known(held)} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={true} wallets={[]} onChanged={() => {}} />)
    expect(panel.text).toContain(securityCopy.why['held-by-others'])
  })
  test('L2, L3, unknown or not read yet: nothing', () => {
    for (const sec of [accountSecurity(status(2), false), accountSecurity(status(2), true), accountSecurity({ state: 'not-read', chainId: 8453, safe: SAFE }, true), undefined]) {
      expect(providers(<SecurityNotice sec={sec} onOpen={() => {}} />).html).toBe('')
    }
  })
})

describe('the panel', () => {
  const body = (sec: AccountSecurity, act = true) => providers(<SecurityPanelBody sec={known(sec)} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={act} wallets={[]} onChanged={() => {}} />)

  test('L0: the gauge, a checklist with what is missing and an action each; the recovery file can be set up (#512)', () => {
    const { html, text } = body(accountSecurity(status(0), false))
    expect(html).toContain('data-level="0"')
    expect(text).toContain(securityCopy.levels[0])
    expect(text).toContain(securityCopy.why['single-method'])
    expect(html).toContain('aria-valuenow="1"')
    // Round 2: a second passkey is offered beside the wallet (off here: no account passkey on this device).
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="security-add-passkey"/)
    expect(text).toContain(securityCopy.addPasskey)
    expect(html).toContain('data-testid="security-add-wallet"')
    // No credential of the account's passkey on this device (none in a test): said, and nothing that signs starts.
    expect(text).toContain(securityCopy.noCredential)
    expect(text).toContain(securityCopy.noWallet)
    // otto/mamoru#512: offered only where the session says Mamoru runs the recovery and warns of one; otherwise said so.
    expect(html).toContain('data-testid="security-file-off"')
    expect(text).toContain(securityCopy.fileOff)
    // Round 2: the passkey backup tick (with its help) replaced the recovery kit.
    expect(html).toContain('data-testid="security-backup-tick"')
    expect(html).toContain('data-testid="security-backup-help"')
    expect(html).not.toContain('security-save-kit')
    expect(html).not.toContain('security-cancel')
  })
  test('#512: with guardian recovery and the alert banner on the session, the recovery file can be set up (off without the account passkey)', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    qc.setQueryData(queryKeys.session, { ...fixtureSession, guardianRecovery: true, recoveryAlertBanner: true } satisfies SessionView)
    const { html, text } = providers(<SecurityPanelBody sec={known(accountSecurity(status(0), false))} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={true} wallets={[]} onChanged={() => {}} />, qc)
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="security-set-up-file"/)
    expect(text).toContain(securityCopy.setUpFile)
    // Round 2: a trusted Safe is the other recovery option.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*data-testid="security-use-safe"/)
    expect(text).toContain(securityCopy.useSafe)
    expect(html).not.toContain('security-file-off')
  })
  test('#512: an account with a Safe on another network is not offered the recovery file (the operator would refuse it)', () => {
    const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
    const sleeves = [
      { accountKey: FIXTURE_ACCOUNT_KEY, chainId: 8453, chain: 'Base', address: SAFE },
      { accountKey: `${FIXTURE_ACCOUNT_KEY}-monad`, chainId: 143, chain: 'Monad', address: SAFE },
    ]
    qc.setQueryData(queryKeys.session, { ...fixtureSession, accountKey: FIXTURE_ACCOUNT_KEY, guardianRecovery: true, recoveryAlertBanner: true, sleeves } satisfies SessionView)
    const { html } = providers(<SecurityPanelBody sec={known(accountSecurity(status(0), false))} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={true} wallets={[]} onChanged={() => {}} />, qc)
    expect(html).toContain('data-testid="security-file-off"')
    for (const id of ['security-set-up-file', 'security-use-safe']) expect(html).not.toContain(id)
  })
  test('L3: everything set, no action at all', () => {
    const { html, text } = body(accountSecurity(status(2), true))
    expect(text).toContain(securityCopy.levels[3])
    expect(html).toContain('aria-valuenow="4"')
    for (const id of ['security-add-passkey', 'security-add-wallet', 'security-set-up-file', 'security-use-safe', 'security-file-off', 'security-cancel']) expect(html).not.toContain(id)
    expect(html.match(/data-done="true"/g)?.length).toBe(4)
    // The tick stays, checked, so the owner can take it back.
    expect(html).toMatch(/data-testid="security-backup-tick" checked=""/)
  })
  test('a recovery that waits: its row and the cancel', () => {
    const { html, text } = body(accountSecurity(status('waiting'), true))
    expect(html).toContain('data-testid="security-item-recovery-waiting"')
    expect(html).toContain('data-testid="security-cancel"')
    expect(text).toContain(securityCopy.cancelRecovery)
  })
  test('otto/mamoru#593: no injected wallet but a WalletConnect id: "Add a wallet" is offered, no "no browser wallet" line', () => {
    const { html, text } = providers(<SecurityPanelBody sec={known(accountSecurity(status(0), false))} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act wallets={[]} walletConnect={'5a7e'.padEnd(32, '0')} onChanged={() => {}} />)
    expect(html).toContain('data-testid="security-add-wallet"')
    expect(html).not.toContain(`title="${securityCopy.noWallet}"`)
    expect(text).not.toContain(securityCopy.noWallet)
    // Without one, as before: off, and the line says why.
    expect(body(accountSecurity(status(0), false)).text).toContain(securityCopy.noWallet)
  })
  test('an /ops view: every action off', () => {
    const { html } = body(accountSecurity(status(0), false), false)
    expect(html).toMatch(/disabled=""[^>]*data-testid="security-add-wallet"/)
    expect(html).toMatch(/disabled=""[^>]*data-testid="security-add-passkey"/)
    expect(html).toMatch(/disabled=""[^>]*data-testid="security-backup-tick"/)
    expect(html).not.toContain('security-no-credential')
  })
  test('round 2: a second passkey on the Safe that Mamoru cannot approve with yet: shown as added, not counted, not offered again', () => {
    const st = { ...status(1), unusableOwners: [WALLET.toLowerCase()] }
    const { html, text } = body(accountSecurity(st, false))
    expect(html).toContain('data-level="0"')
    expect(html).toContain('data-testid="security-passkey-pending"')
    expect(text).toContain(securityCopy.passkeyPendingState)
    expect(html).not.toContain('security-add-passkey')
    expect(html).toContain('data-testid="security-add-wallet"')
  })
  test('a Safe that needs 2 signatures is never offered an add (it would lower the threshold to 1)', () => {
    const s2 = { ...status(1), threshold: '2', methods: { signing: 2, recovery: 0, ok: false } }
    const { html, text } = body(accountSecurity(s2, false))
    expect(html).toContain('data-testid="security-threshold-off"')
    expect(text).toContain(securityCopy.thresholdOff)
    expect(html).not.toContain('security-add-wallet')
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
    const c = cancelRecoveryTx(7n, baseRegistry)
    const ok: GuardianToSign = { prepareId: 'c', action: 'cancel', safe: SAFE, chainId: 8453, safeTxHash: safeTxHashOf(SAFE, 8453, c), tx: { to: c.to, value: '0', data: c.data, operation: c.operation, nonce: '7' }, expiresAt: new Date(Date.now() + 60_000).toISOString() }
    expect(await prepareCancel({ guardianCancelPrepare: async () => ok }, FIXTURE_ACCOUNT_KEY, SAFE)).toEqual(ok)
    const add: GuardianToSign = { ...ok, tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' }, safeTxHash: safeTxHashOf(SAFE, 8453, tx) }
    await expect(prepareCancel({ guardianCancelPrepare: async () => add }, FIXTURE_ACCOUNT_KEY, SAFE)).rejects.toThrow(NOT_CONFIRMED)
    // A valid guardian setup (enable the module, add a guardian), honestly hashed, sent as the answer to a cancel prepare:
    // refused whether it says 'setup' or poses as 'cancel'.
    const g = guardianSetupTx(SAFE, getAddress(FILE), 7n, { registry: baseRegistry })
    const setup: GuardianToSign = { ...ok, action: 'setup', guardian: getAddress(FILE), tx: { to: g.to, value: '0', data: g.data, operation: g.operation, nonce: '7' }, safeTxHash: safeTxHashOf(SAFE, 8453, g) }
    for (const p of [setup, { ...setup, action: 'cancel' as const }]) {
      await expect(prepareCancel({ guardianCancelPrepare: async () => p }, FIXTURE_ACCOUNT_KEY, SAFE)).rejects.toThrow(NOT_CONFIRMED)
    }
    // The cancel itself, but labelled otherwise, on another chain or Safe, with another hash, or as a delegatecall.
    for (const p of [{ ...ok, action: 'setup' as const }, { ...ok, chainId: 143 }, { ...ok, safe: WALLET }, { ...ok, safeTxHash: `0x${'00'.repeat(32)}` as `0x${string}` }, { ...ok, tx: { ...ok.tx, operation: 1 as const } }]) {
      expect(() => checkCancelPrepared(p, SAFE)).toThrow(NOT_CONFIRMED)
    }
    // approveCancel checks again and refuses without the account's credential before any prompt.
    await expect(approveCancel({ guardianCancel: async () => ({ state: 'done', status: status(0) }) }, FIXTURE_ACCOUNT_KEY, SAFE, setup, 'cred')).rejects.toThrow(NOT_CONFIRMED)
    await expect(approveCancel({ guardianCancel: async () => ({ state: 'done', status: status(0) }) }, FIXTURE_ACCOUNT_KEY, SAFE, ok, undefined)).rejects.toThrow(NO_CREDENTIAL)
  })
  test('#508: the add on Monad and on Ethereum is checked for that chain and Safe before the passkey is asked; in-sync networks are skipped', async () => {
    const MONAD_SAFE = getAddress(`0x5a7e${'66'.repeat(18)}`)
    const on = (safe: typeof SAFE, chainId: number): BackupToSign => {
      const t = addOwnerTx(safe, WALLET, 7n)
      return prepared({ safe, chainId, tx: { to: t.to, value: '0', data: t.data, operation: 0, nonce: '7' }, safeTxHash: safeTxHashOf(safe, chainId, t) })
    }
    const answers = (m: Record<number, FollowAnswer>) => ({ backupOwnerFollow: async (_k: string, b: { chainId: number }) => m[b.chainId]! })
    const monad = await nextFollow(answers({ 143: { state: 'sign', chainId: 143, network: 'Monad', prepared: on(MONAD_SAFE, 143) }, 1: { state: 'none', chainId: 1 } }), FIXTURE_ACCOUNT_KEY, SAFE)
    expect(monad).toMatchObject({ chainId: 143, network: 'Monad' })
    const eth = await nextFollow(answers({ 143: { state: 'in-sync', chainId: 143 }, 1: { state: 'sign', chainId: 1, network: 'Ethereum', prepared: on(SAFE, 1) } }), FIXTURE_ACCOUNT_KEY, SAFE)
    expect(eth).toMatchObject({ chainId: 1, network: 'Ethereum' })
    expect(await nextFollow(answers({ 143: { state: 'in-sync', chainId: 143 }, 1: { state: 'none', chainId: 1 } }), FIXTURE_ACCOUNT_KEY, SAFE)).toBeNull()
    // an add sent on a network and not run yet: said so, nothing to approve
    await expect(nextFollow(answers({ 143: { state: 'pending', chainId: 143 }, 1: { state: 'none', chainId: 1 } }), FIXTURE_ACCOUNT_KEY, SAFE)).rejects.toThrow(FOLLOW_PENDING)
    // a Base hash offered as Monad's, an Ethereum Safe that is not the home's address, a chain that does not match the question
    for (const bad of [
      { 143: { state: 'sign', chainId: 143, network: 'Monad', prepared: { ...on(MONAD_SAFE, 143), safeTxHash: on(MONAD_SAFE, 8453).safeTxHash } }, 1: { state: 'none', chainId: 1 } },
      { 143: { state: 'none', chainId: 143 }, 1: { state: 'sign', chainId: 1, network: 'Ethereum', prepared: on(MONAD_SAFE, 1) } },
      { 143: { state: 'sign', chainId: 1, network: 'Monad', prepared: on(MONAD_SAFE, 1) }, 1: { state: 'none', chainId: 1 } },
    ] as Record<number, FollowAnswer>[]) {
      await expect(nextFollow(answers(bad), FIXTURE_ACCOUNT_KEY, SAFE)).rejects.toThrow(NOT_CONFIRMED)
    }
    let sent = 0
    const submit = { backupOwnerFollowSubmit: async () => (sent++, { state: 'done' as const, chainId: 143, safe: MONAD_SAFE, backup: WALLET, owners: [] }) }
    await expect(approveFollow(submit, FIXTURE_ACCOUNT_KEY, SAFE, monad!, undefined)).rejects.toThrow(NO_CREDENTIAL)
    await expect(approveFollow(submit, FIXTURE_ACCOUNT_KEY, SAFE, { ...monad!, chainId: 1 }, 'cred')).rejects.toThrow(NOT_CONFIRMED)
    expect(sent).toBe(0)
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
      return providers(<SecurityPanelBody sec={known(accountSecurity(status(0), false))} accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} act={true} wallets={[]} onChanged={() => {}} />, qc).html
    }
    const off = /<input[^>]*disabled=""[^>]*data-testid="security-backup-tick"/
    expect(panel({ ...fixtureSession })).toMatch(off)
    expect(panel({ ...fixtureSession, passkeyRef: 'a' })).not.toMatch(off)
  })
})
