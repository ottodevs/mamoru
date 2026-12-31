import { describe, expect, test } from 'bun:test'
import type { GuardianStatusJson } from '@mamoru/account/guardian'
import { ownersAfterRemove, removeOwnerTx, safeTxHashOf, addOwnerTx, SENTINEL } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, revokeGuardianTx } from '@mamoru/account/guardian'
import { address, baseRegistry } from '@mamoru/registry'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { getAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { ApiContext } from '../../src/web/api/client.ts'
import { PASSKEY_SIGNER, SignersList, signersCopy } from '../../src/web/components/signers.tsx'
import { fixtureClient } from '../../src/web/fixtures/client.ts'
import { FIXTURE_ACCOUNT_KEY, FIXTURE_ADDRESS } from '../../src/web/fixtures/empty-account.ts'
import { checkFollowPrepared, checkRemovePrepared, NOT_CONFIRMED, OTHER_CHANGE, type BackupToSign } from '../../src/web/lib/account-security.ts'
import { approveRemoval, checkGuardianRemovePrepared, prepareFileRemoval, prepareOwnerRemoval, type ReadyRemoval } from '../../src/web/lib/signers.ts'
import type { GuardianToSign } from '../../src/web/lib/guardian.ts'
import { render } from './render.ts'

// otto/mamoru#594: Settings > Security > Signers, and the checks the browser runs on a prepared removal before the
// passkey signs it. The dialog's steps (refused, typed confirmation) are driven in a browser: signers.pw.ts.

const SAFE = getAddress(FIXTURE_ADDRESS) as Address
const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const WALLET = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8') as Address
const FILE = getAddress('0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc') as Address

function status(owners: Address[], guardians: Address[] = []): GuardianStatusJson & { ownerKinds?: Record<string, 'wallet' | 'passkey'> } {
  return {
    state: 'deployed',
    chainId: 8453,
    safe: SAFE.toLowerCase(),
    owners: owners.map((o) => o.toLowerCase()),
    threshold: '1',
    nonce: '7',
    moduleEnabled: guardians.length > 0,
    guardians: guardians.map((g) => g.toLowerCase()),
    guardianThreshold: guardians.length ? '1' : '0',
    recoveryNonce: '0',
    request: null,
    methods: { signing: owners.length, recovery: guardians.length ? 1 : 0, ok: true },
    guardiansIndependent: true,
    ownerKinds: { [WALLET.toLowerCase()]: 'wallet' },
  }
}

const view = (s: ReturnType<typeof status>) =>
  render(
    <ApiContext.Provider value={fixtureClient}>
      <QueryClientProvider client={new QueryClient()}>
        <SignersList accountKey={FIXTURE_ACCOUNT_KEY} address={SAFE} status={s} act onChanged={() => undefined} />
      </QueryClientProvider>
    </ApiContext.Provider>,
  )

function removal(owners: Address[], owner: Address, over: Partial<BackupToSign> = {}): BackupToSign {
  const prev = owners.findIndex((o) => o === owner) === 0 ? SENTINEL : owners[owners.indexOf(owner) - 1]!
  const tx = removeOwnerTx(SAFE, prev, owner, 7n)
  return { prepareId: 'p', op: 'remove', prev, safe: SAFE, chainId: 8453, safeTxHash: safeTxHashOf(SAFE, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' }, backup: owner, owners, expectedOwners: ownersAfterRemove(owners, owner), expiresAt: 'x', ...over }
}

describe('#594: the signers list', () => {
  test('the passkey address the list treats as primary is the registry one', () => {
    expect(PASSKEY_SIGNER).toBe(SIGNER.toLowerCase())
  })

  test('every signer, the primary passkey without a Remove, the others with one', () => {
    const { html, text } = view(status([WALLET, SIGNER], [FILE]))
    expect(text).toContain(signersCopy.primary)
    expect(text).toContain(signersCopy.wallet)
    expect(text).toContain(signersCopy.file)
    expect(html.split('data-testid="signer-remove"').length - 1).toBe(2)
    expect(html).toContain('data-primary="true"')
  })

  test('a second passkey Mamoru cannot approve with is listed and says so', () => {
    const s = { ...status([WALLET, SIGNER]), unusableOwners: [WALLET.toLowerCase()], ownerKinds: { [WALLET.toLowerCase()]: 'passkey' as const } }
    const { text } = view(s)
    expect(text).toContain(signersCopy.passkey)
    expect(text).toContain(signersCopy.unusable)
  })
})

describe('#594: the browser checks a prepared removal again', () => {
  test('#676: with another change for another network, it never gets to a button', async () => {
    const MONAD_SAFE = getAddress(`0x5a7e${'66'.repeat(18)}`)
    const other = (tx: ReturnType<typeof removeOwnerTx> | ReturnType<typeof addOwnerTx>, over: Partial<BackupToSign> = {}) => {
      const { prepareId: _, ...p } = removal([WALLET, SIGNER], WALLET, { safe: MONAD_SAFE, chainId: 143, safeTxHash: safeTxHashOf(MONAD_SAFE, 143, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' }, ...over })
      return prepareOwnerRemoval({ signerRemovePrepare: async () => removal([WALLET, SIGNER], WALLET, { next: [{ chainId: 143, network: 'Monad', prepared: p }] }) }, 'k', SAFE, WALLET)
    }
    expect(await other(removeOwnerTx(MONAD_SAFE, SENTINEL, WALLET, 7n))).toMatchObject({ kind: 'owner', owner: WALLET })
    await expect(other(addOwnerTx(MONAD_SAFE, FILE, 7n), { op: undefined, prev: undefined, backup: FILE, expectedOwners: [FILE, WALLET, SIGNER] })).rejects.toThrow(OTHER_CHANGE)
  })

  test('exactly removeOwner(prev, owner, 1) on this Safe passes', () => {
    expect(() => checkRemovePrepared(removal([WALLET, SIGNER], WALLET), SAFE, WALLET)).not.toThrow()
  })

  test('another owner, the passkey signer, a wrong prev, an add, or another hash is refused', () => {
    const ok = removal([WALLET, SIGNER], WALLET)
    expect(() => checkRemovePrepared(ok, SAFE, SIGNER)).toThrow(NOT_CONFIRMED)
    expect(() => checkRemovePrepared(removal([WALLET, SIGNER], SIGNER), SAFE, SIGNER)).toThrow(NOT_CONFIRMED)
    expect(() => checkRemovePrepared({ ...ok, prev: SIGNER }, SAFE, WALLET)).toThrow(NOT_CONFIRMED)
    const add = addOwnerTx(SAFE, WALLET, 7n)
    expect(() => checkRemovePrepared({ ...ok, tx: { ...ok.tx, data: add.data } }, SAFE, WALLET)).toThrow(NOT_CONFIRMED)
    expect(() => checkRemovePrepared({ ...ok, safeTxHash: `0x${'00'.repeat(32)}` }, SAFE, WALLET)).toThrow(NOT_CONFIRMED)
    expect(() => checkRemovePrepared({ ...ok, expectedOwners: [WALLET] }, SAFE, WALLET)).toThrow(NOT_CONFIRMED)
  })

  test('a follower removal is checked as a removal on that network', () => {
    const tx = removeOwnerTx(SAFE, SENTINEL, WALLET, 2n)
    const p = { ...removal([WALLET, SIGNER], WALLET), chainId: 1, safeTxHash: safeTxHashOf(SAFE, 1, tx), tx: { to: tx.to, value: '0' as const, data: tx.data, operation: 0 as const, nonce: '2' } }
    const want = { op: 'remove', owner: WALLET } as const
    expect(() => checkFollowPrepared(p, SAFE, 1, want)).not.toThrow()
    expect(() => checkFollowPrepared(p, SAFE, 1, { op: 'add', owner: WALLET })).toThrow(OTHER_CHANGE)
    expect(() => checkFollowPrepared(p, SAFE, 1, { op: 'remove', owner: SIGNER })).toThrow(OTHER_CHANGE)
    expect(() => checkFollowPrepared({ ...p, chainId: 8453 }, SAFE, 1, want)).toThrow(NOT_CONFIRMED)
  })

  test('the recovery file: exactly the revoke of this guardian', () => {
    const tx = revokeGuardianTx(SENTINEL, FILE, 0n, 7n, RECOVERY_MODULE)
    const p: GuardianToSign = { prepareId: 'g', action: 'remove', safe: SAFE, chainId: 8453, safeTxHash: safeTxHashOf(SAFE, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' }, guardian: FILE, expiresAt: 'x' }
    expect(() => checkGuardianRemovePrepared(p, SAFE, FILE, [FILE], RECOVERY_MODULE)).not.toThrow()
    expect(() => checkGuardianRemovePrepared({ ...p, guardian: WALLET }, SAFE, FILE, [FILE], RECOVERY_MODULE)).toThrow(NOT_CONFIRMED)
    expect(() => checkGuardianRemovePrepared({ ...p, action: 'cancel' }, SAFE, FILE, [FILE], RECOVERY_MODULE)).toThrow(NOT_CONFIRMED)
    expect(() => checkGuardianRemovePrepared(p, SAFE, FILE, [WALLET, FILE], RECOVERY_MODULE)).toThrow(NOT_CONFIRMED)
  })

  test('the recovery file: on the module the owner was shown, and on no other one of the network (#615)', async () => {
    const LONG = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'
    const on = (module: typeof RECOVERY_MODULE): GuardianToSign => {
      const tx = revokeGuardianTx(SENTINEL, FILE, 0n, 7n, module)
      return { prepareId: 'g', action: 'remove', safe: SAFE, chainId: 8453, safeTxHash: safeTxHashOf(SAFE, 8453, tx), tx: { to: tx.to, value: '0', data: tx.data, operation: 0, nonce: '7' }, guardian: FILE, module, expiresAt: '2099-01-01T00:00:00Z' }
    }
    const ask = (built: typeof RECOVERY_MODULE, shown: string | null | undefined) => prepareFileRemoval({ guardianRemovePrepare: async () => on(built) }, 'k', SAFE, FILE, [FILE], shown)
    expect(await ask(LONG, LONG.toLowerCase())).toMatchObject({ kind: 'recovery-file', module: LONG.toLowerCase() })
    await expect(ask(RECOVERY_MODULE, LONG.toLowerCase())).rejects.toThrow(NOT_CONFIRMED)
    await expect(ask(LONG, RECOVERY_MODULE)).rejects.toThrow(NOT_CONFIRMED)
    // A page that was told no module, by an operator from before: the 7-day one, the only one that operator knew.
    for (const none of [undefined, null]) {
      expect(await ask(RECOVERY_MODULE, none)).toMatchObject({ module: RECOVERY_MODULE })
      await expect(ask(LONG, none)).rejects.toThrow(NOT_CONFIRMED)
    }
    // Checked again at the last tap.
    const ready = { ...(await ask(LONG, LONG)), prepared: on(RECOVERY_MODULE) } as ReadyRemoval
    const never = async () => {
      throw new Error('sent')
    }
    await expect(approveRemoval({ signerRemove: never, guardianRemove: never }, 'k', SAFE, ready, undefined)).rejects.toThrow(NOT_CONFIRMED)
  })
})
