import { describe, expect, test } from 'bun:test'
import { decodeFunctionData, getAddress, hashTypedData, zeroAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, Hex } from '@mamoru/domain'
import { address, baseRegistry, safeAbi } from '@mamoru/registry'
import { safeTxTypedData } from '../safe/index.ts'
import {
  followerBackup,
  followerState,
  ownerAddsFor,
  backupOwnerChallenge,
  BackupOwnerError,
  deploymentOwnerTxs,
  methodsOf,
  ownerReport,
  ownerReportJson,
  passkeyRisk,
  planBackupOwner,
  readSafe,
  runBackupPlan,
  SENTINEL,
  verifyBackupProof,
  type BackupDeps,
  type SafeRead,
  type SafeTarget,
  type VerifiedBackup,
} from './index.ts'

const SIGNER = address('SafeWebAuthnSharedSigner', baseRegistry)
const HOME = getAddress('0x1111111111111111111111111111111111111111')
const REMOTE = getAddress('0x2222222222222222222222222222222222222222')
const SAFE7579 = getAddress('0x7579EE8307284F293B1927136486880611F20002')
const OTHER = getAddress('0x3333333333333333333333333333333333333333')
const wallet = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
const BACKUP = wallet.address

const safeRead = (owners: Address[], extra: Partial<Extract<SafeRead, { kind: 'safe' }>> = {}): SafeRead => ({
  kind: 'safe',
  owners,
  threshold: 1n,
  nonce: 7n,
  modules: [SAFE7579],
  moreModules: false,
  guard: zeroAddress,
  ...extra,
})

const targets: SafeTarget[] = [
  { chainId: 8453, safe: HOME, role: 'home' },
  { chainId: 143, safe: REMOTE, role: 'remote' },
  { chainId: 1, safe: HOME, role: 'sibling', deployOwners: [SIGNER] },
]

const verified: VerifiedBackup = { kind: 'recovery-file', address: BACKUP, verified: true }

describe('methodsOf: the /ops rule', () => {
  test('one owner at threshold 1 is below the minimum; two are not', () => {
    expect(methodsOf(safeRead([SIGNER]) as never).ok).toBe(false)
    expect(methodsOf(safeRead([BACKUP, SIGNER]) as never)).toEqual({ signing: 2, recovery: 0, ok: true })
  })
  test('two owners at threshold 2: losing one locks the Safe', () => {
    expect(methodsOf(safeRead([BACKUP, SIGNER], { threshold: 2n }) as never).ok).toBe(false)
  })
  test('one owner plus a known recovery module meets it; Safe7579 never counts', () => {
    expect(methodsOf(safeRead([SIGNER], { modules: [SAFE7579, OTHER] }) as never, [OTHER])).toEqual({ signing: 1, recovery: 1, ok: true })
    expect(methodsOf(safeRead([SIGNER]) as never, [OTHER]).ok).toBe(false)
  })
})

describe('readSafe', () => {
  const guardWord = (a: Address) => `0x${'0'.repeat(24)}${a.slice(2)}` as Hex
  const client = (code: Hex | undefined, fail?: string) => ({
    getCode: async () => code,
    readContract: async ({ functionName }: { functionName: string }) => {
      if (fail === functionName) throw new Error('HTTP request failed.\nURL: hidden')
      return (
        {
          getOwners: [SIGNER.toLowerCase()],
          getThreshold: 1n,
          nonce: 3n,
          getModulesPaginated: [[SAFE7579], SENTINEL],
          getStorageAt: guardWord(zeroAddress),
        } as Record<string, unknown>
      )[functionName]
    },
  })
  test('a Safe: owners checksummed, no guard, modules complete', async () => {
    expect(await readSafe(client('0x6080'), HOME)).toEqual(safeRead([SIGNER], { nonce: 3n }))
  })
  test('no code is not deployed; a failed call is not read, never "no owners"', async () => {
    expect(await readSafe(client(undefined), HOME)).toEqual({ kind: 'none' })
    expect(await readSafe(client('0x'), HOME)).toEqual({ kind: 'none' })
    expect(await readSafe(client('0x6080', 'getOwners'), HOME)).toEqual({ kind: 'unread', error: 'HTTP request failed.' })
  })
})

describe('ownerReport (#494)', () => {
  test('today: one owner everywhere, consistent but below the minimum on every deployed chain', () => {
    const r = ownerReport(targets, [safeRead([SIGNER]), safeRead([SIGNER]), { kind: 'none' }])
    expect(r.meetsInvariant).toBe(false)
    expect(r.consistent).toBe(true)
    expect(r.reference).toEqual({ chainId: 8453, owners: [SIGNER], threshold: 1n })
    expect(r.issues.map((i) => [i.code, i.chainId])).toEqual([
      ['BELOW_MINIMUM', 8453],
      ['BELOW_MINIMUM', 143],
    ])
    expect(r.chains[0]!.passkey).toBe(true)
  })
  test('the backup on every deployed chain, an undeployed sibling that would come up without it: met, not consistent', () => {
    const r = ownerReport(targets, [safeRead([BACKUP, SIGNER]), safeRead([BACKUP, SIGNER]), { kind: 'none' }])
    expect(r.meetsInvariant).toBe(true)
    expect(r.consistent).toBe(false)
    expect(r.issues).toEqual([{ code: 'UNDEPLOYED_BEHIND', chainId: 1, deployOwners: [SIGNER], reference: [BACKUP, SIGNER] }])
  })
  test('a V4 remote that follows the home is never behind', () => {
    const t = [targets[0]!, { ...targets[1]!, deployOwners: 'current' as const }]
    const r = ownerReport(t, [safeRead([BACKUP, SIGNER]), { kind: 'none' }])
    expect(r.consistent).toBe(true)
    expect(r.meetsInvariant).toBe(true)
  })
  test('halfway: the home has the backup, the remote does not', () => {
    const r = ownerReport(targets.slice(0, 2), [safeRead([BACKUP, SIGNER]), safeRead([SIGNER])])
    expect(r.meetsInvariant).toBe(false)
    expect(r.consistent).toBe(false)
    expect(r.issues.map((i) => i.code)).toEqual(['BELOW_MINIMUM', 'OWNERS_DIFFER'])
  })
  test('same owners in another order differ (V4 hashes the list in order); so does the threshold', () => {
    const r = ownerReport(targets.slice(0, 2), [safeRead([BACKUP, SIGNER]), safeRead([SIGNER, BACKUP], { threshold: 2n })])
    expect(r.issues.map((i) => i.code)).toEqual(['BELOW_MINIMUM', 'OWNER_ORDER_DIFFERS', 'THRESHOLD_DIFFERS'])
  })
  test('two Safes on one chain (a V3 and a V4 remote on Monad) are each compared with the reference', () => {
    const t: SafeTarget[] = [targets[0]!, targets[1]!, { chainId: 143, safe: OTHER, role: 'remote' }]
    const r = ownerReport(t, [safeRead([BACKUP, SIGNER]), safeRead([BACKUP, SIGNER]), safeRead([SIGNER])])
    expect(r.issues.map((i) => [i.code, i.chainId])).toEqual([
      ['BELOW_MINIMUM', 143],
      ['OWNERS_DIFFER', 143],
    ])
    expect(ownerReport([{ ...targets[0]!, role: 'remote' }, { ...targets[1]!, chainId: 8453 }], [safeRead([BACKUP, SIGNER]), safeRead([SIGNER])]).consistent).toBe(false)
  })
  test('a chain not read: neither met nor consistent, whatever the others say', () => {
    const r = ownerReport(targets.slice(0, 2), [safeRead([BACKUP, SIGNER]), { kind: 'unread', error: 'timeout' }])
    expect(r.meetsInvariant).toBe(false)
    expect(r.consistent).toBe(false)
    expect(r.issues).toEqual([{ code: 'NOT_READ', chainId: 143, error: 'timeout' }])
  })
  test('nothing deployed anywhere does not meet the rule; the reference falls back to the first deployed chain', () => {
    expect(ownerReport(targets.slice(0, 1), [{ kind: 'none' }]).meetsInvariant).toBe(false)
    expect(ownerReport(targets.slice(0, 2), [{ kind: 'none' }, safeRead([SIGNER])]).reference?.chainId).toBe(143)
  })
  test('a guard is flagged', () => {
    expect(ownerReport(targets.slice(0, 1), [safeRead([BACKUP, SIGNER], { guard: OTHER })]).issues).toEqual([{ code: 'GUARD_SET', chainId: 8453, guard: OTHER }])
  })
  test('JSON for the app and /ops: lowercase addresses, decimal strings, a state per chain', () => {
    const j = ownerReportJson(ownerReport(targets, [safeRead([BACKUP, SIGNER]), safeRead([SIGNER]), { kind: 'none' }]))
    expect(JSON.parse(JSON.stringify(j))).toEqual(j)
    expect(j.chains.map((c) => c.state)).toEqual(['ok', 'below-minimum', 'not-deployed'])
    expect(j.chains[0]).toMatchObject({ owners: [BACKUP.toLowerCase(), SIGNER.toLowerCase()], threshold: '1', methods: { signing: 2, recovery: 0, ok: true } })
    expect(j.issues[1]).toEqual({ code: 'OWNERS_DIFFER', chainId: 143, owners: [SIGNER.toLowerCase()], reference: [BACKUP.toLowerCase(), SIGNER.toLowerCase()] } as never)
  })
})

describe('verifyBackupProof', () => {
  const issuedAt = '2026-12-03T10:00:00.000Z'
  const now = Date.parse(issuedAt) + 60_000
  const nonce = 'n0nce-abcdef12'
  const message = backupOwnerChallenge({ account: HOME, backup: BACKUP, nonce, issuedAt })
  const sign = (m = message) => wallet.signMessage({ message: m })
  test('a wallet or recovery file that signed this account’s challenge', async () => {
    const v = await verifyBackupProof({ kind: 'wallet', address: BACKUP, message, signature: await sign() }, { account: HOME, nonce, issuedAt, now })
    expect(v).toEqual({ kind: 'wallet', address: BACKUP, verified: true })
  })
  test('refusals: another account or nonce, too old, someone else’s signature, reserved addresses', async () => {
    const signature = await sign()
    const code = (p: Promise<unknown>) => p.then(() => 'ok', (e: BackupOwnerError) => e.code)
    expect(await code(verifyBackupProof({ kind: 'wallet', address: BACKUP, message, signature }, { account: REMOTE, nonce, issuedAt, now }))).toBe('WRONG_MESSAGE')
    expect(await code(verifyBackupProof({ kind: 'wallet', address: BACKUP, message, signature }, { account: HOME, nonce: 'another-nonce', issuedAt, now }))).toBe('WRONG_MESSAGE')
    expect(await code(verifyBackupProof({ kind: 'wallet', address: BACKUP, message, signature }, { account: HOME, nonce, issuedAt, now: now + 3_600_000 }))).toBe('EXPIRED')
    const other = backupOwnerChallenge({ account: HOME, backup: OTHER, nonce, issuedAt })
    expect(await code(verifyBackupProof({ kind: 'wallet', address: OTHER, message: other, signature: await sign(other) }, { account: HOME, nonce, issuedAt, now }))).toBe('BAD_SIGNATURE')
    expect(await code(verifyBackupProof({ kind: 'wallet', address: HOME, message, signature }, { account: HOME, nonce, issuedAt, now }))).toBe('NOT_AN_OWNER_ADDRESS')
    expect(await code(verifyBackupProof({ kind: 'wallet', address: SENTINEL, message, signature }, { account: HOME, nonce, issuedAt, now }))).toBe('NOT_AN_OWNER_ADDRESS')
  })
  test('the challenge refuses a nonce that could break its lines', () => {
    expect(() => backupOwnerChallenge({ account: HOME, backup: BACKUP, nonce: 'abc\nAccount: 0x0', issuedAt })).toThrow()
  })
})

describe('planBackupOwner (#493)', () => {
  test('a deployed Safe gets addOwnerWithThreshold(backup, 1) to itself at its nonce, signed over its own chain id', () => {
    const plan = planBackupOwner(targets, [safeRead([SIGNER]), safeRead([SIGNER], { nonce: 0n }), { kind: 'none' }], verified)
    const [home, remote, sibling] = plan.steps
    expect(home?.kind).toBe('add')
    if (home?.kind !== 'add' || remote?.kind !== 'add') throw new Error('unreachable')
    expect(home.tx).toMatchObject({ to: HOME, value: 0n, operation: 0, nonce: 7n })
    expect(decodeFunctionData({ abi: safeAbi, data: home.tx.data })).toEqual({ functionName: 'addOwnerWithThreshold', args: [BACKUP, 1n] })
    expect(home.safeTxHash).toBe(hashTypedData(safeTxTypedData(HOME, 8453, home.tx)))
    expect(home.expectedOwners).toEqual([BACKUP, SIGNER])
    expect(remote.tx.nonce).toBe(0n)
    expect(remote.safeTxHash).not.toBe(hashTypedData(safeTxTypedData(REMOTE, 8453, remote.tx)))
    expect(sibling).toEqual({ kind: 'record', target: targets[2]!, followsHome: false, intendedOwners: [BACKUP, SIGNER] })
  })
  test('already an owner, not read, a guard, threshold 2, no passkey owner: nothing is signed there', () => {
    const t = [0, 1, 2, 3, 4].map((i) => ({ chainId: 8453 + i, safe: getAddress(`0x${String(i + 4).repeat(40)}`), role: 'remote' as const }))
    const plan = planBackupOwner(t, [safeRead([BACKUP, SIGNER]), { kind: 'unread', error: 'x' }, safeRead([SIGNER], { guard: OTHER }), safeRead([SIGNER, OTHER], { threshold: 2n }), safeRead([OTHER])], verified)
    expect(plan.steps.map((s) => (s.kind === 'blocked' ? s.reason : s.kind))).toEqual(['present', 'NOT_READ', 'GUARD_SET', 'THRESHOLD_NOT_ONE', 'NO_PASSKEY_OWNER'])
  })
  test('a V4 remote not deployed yet follows the home: nothing to record', () => {
    const plan = planBackupOwner([{ ...targets[1]!, deployOwners: 'current' }], [{ kind: 'none' }], verified)
    expect(plan.steps[0]).toMatchObject({ kind: 'record', followsHome: true, intendedOwners: [] })
  })
  test('an undeployed Safe with no known deploy owners is not guessed', () => {
    expect(planBackupOwner([targets[1]!], [{ kind: 'none' }], verified).steps[0]).toMatchObject({ kind: 'blocked', reason: 'NOT_READ' })
  })
  test('refused: no proof, the passkey signer as backup, the Safe as its own backup', () => {
    expect(() => planBackupOwner(targets, [], { ...verified, verified: false as true })).toThrow(BackupOwnerError)
    expect(() => planBackupOwner([], [], { ...verified, address: SIGNER })).toThrow(BackupOwnerError)
    expect(planBackupOwner([targets[0]!], [safeRead([SIGNER])], { ...verified, address: HOME }).steps[0]).toMatchObject({ kind: 'blocked', reason: 'BACKUP_IS_THIS_SAFE' })
  })
})

/** Safes in memory: execTransaction of an addOwner puts the owner first and spends the nonce, as Safe 1.4.1 does. */
function fakeChains(initial: Record<string, SafeRead>) {
  const state = new Map(Object.entries(initial))
  const key = (t: SafeTarget) => `${t.chainId}:${t.safe}`
  const fail = new Map<string, 'submit' | 'submit-after-landing' | 'reread'>()
  const signed: Hex[] = []
  const deps: BackupDeps = {
    sign: async (step) => {
      signed.push(step.safeTxHash)
      return `0x${'ab'.repeat(65)}`
    },
    submit: async (step) => {
      const k = key(step.target)
      const mode = fail.get(k)
      if (mode === 'submit') throw new Error('relayer: nonce too low')
      const s = state.get(k)!
      if (s.kind !== 'safe' || s.nonce !== step.tx.nonce) throw new Error('GS026')
      const { args } = decodeFunctionData({ abi: safeAbi, data: step.tx.data }) as unknown as { args: [Address, bigint] }
      state.set(k, { ...s, owners: [args[0], ...s.owners], nonce: s.nonce + 1n })
      if (mode === 'submit-after-landing') throw new Error('timeout waiting for the receipt')
      return `0x${'cd'.repeat(32)}`
    },
    reread: async (t) => {
      if (fail.get(key(t)) === 'reread') throw new Error('rpc down')
      return state.get(key(t)) ?? { kind: 'none' }
    },
    isCancel: (e) => e instanceof DOMException && e.name === 'NotAllowedError',
  }
  return { state, deps, fail, signed, key }
}

describe('runBackupPlan', () => {
  const two = targets.slice(0, 2)
  const start = () => fakeChains({ [`8453:${HOME}`]: safeRead([SIGNER]), [`143:${REMOTE}`]: safeRead([SIGNER], { nonce: 0n }) })

  test('every chain: the backup lands on each, the account meets the rule and is consistent', async () => {
    const f = start()
    const reads = await Promise.all(two.map((t) => f.deps.reread(t)))
    const r = await runBackupPlan(planBackupOwner(two, reads, verified), f.deps)
    expect(r.outcomes.map((o) => o.state)).toEqual(['done', 'done'])
    expect(r.complete).toBe(true)
    expect(r.report.meetsInvariant).toBe(true)
    expect(r.report.consistent).toBe(true)
    expect(f.signed).toHaveLength(2)
  })

  test('failure halfway: Base lands, Monad fails; the state says so, and planning again finishes only Monad', async () => {
    const f = start()
    f.fail.set(`143:${REMOTE}`, 'submit')
    const reads = await Promise.all(two.map((t) => f.deps.reread(t)))
    const first = await runBackupPlan(planBackupOwner(two, reads, verified), f.deps)
    expect(first.outcomes).toEqual([
      { chainId: 8453, safe: HOME, state: 'done', txHash: `0x${'cd'.repeat(32)}`, owners: [BACKUP, SIGNER] },
      { chainId: 143, safe: REMOTE, state: 'failed', stage: 'submit', error: 'relayer: nonce too low' },
    ])
    expect(first.complete).toBe(false)
    expect(first.report.meetsInvariant).toBe(false)
    expect(first.report.issues.map((i) => [i.code, i.chainId])).toEqual([
      ['BELOW_MINIMUM', 143],
      ['OWNERS_DIFFER', 143],
    ])
    // Withdrawals: both Safes still have the passkey at threshold 1, nothing was removed.
    expect([...f.state.values()].every((s) => s.kind === 'safe' && s.owners.includes(SIGNER) && s.threshold === 1n)).toBe(true)

    f.fail.clear()
    const again = planBackupOwner(two, await Promise.all(two.map((t) => f.deps.reread(t))), verified)
    expect(again.steps.map((s) => s.kind)).toEqual(['present', 'add'])
    const second = await runBackupPlan(again, f.deps)
    expect(second.outcomes.map((o) => o.state)).toEqual(['present', 'done'])
    expect(second.complete).toBe(true)
    expect(second.report.consistent).toBe(true)
    expect(f.signed).toHaveLength(3)
  })

  test('a transaction that landed although its sender saw an error counts as done', async () => {
    const f = start()
    f.fail.set(`143:${REMOTE}`, 'submit-after-landing')
    const r = await runBackupPlan(planBackupOwner(two, await Promise.all(two.map((t) => f.deps.reread(t))), verified), f.deps)
    expect(r.outcomes.map((o) => o.state)).toEqual(['done', 'done'])
    expect(r.complete).toBe(true)
  })

  test('the owner closes the passkey prompt: nothing more is asked, what is done stays done', async () => {
    const f = start()
    const sign = f.deps.sign
    f.deps.sign = async (step) => {
      if (step.target.chainId === 143) throw new DOMException('closed', 'NotAllowedError')
      return sign(step)
    }
    const three = [...two, { chainId: 10, safe: OTHER, role: 'remote' as const }]
    f.state.set(`10:${OTHER}`, safeRead([SIGNER]))
    const r = await runBackupPlan(planBackupOwner(three, await Promise.all(three.map((t) => f.deps.reread(t))), verified), f.deps)
    expect(r.outcomes.map((o) => o.state)).toEqual(['done', 'cancelled', 'skipped'])
    expect(r.complete).toBe(false)
  })

  test('home first, whatever the order of the targets; outcomes in the plan’s order', async () => {
    const f = start()
    const order: number[] = []
    const sign = f.deps.sign
    f.deps.sign = async (s) => (order.push(s.target.chainId), sign(s))
    const rev = [two[1]!, two[0]!]
    const r = await runBackupPlan(planBackupOwner(rev, await Promise.all(rev.map((t) => f.deps.reread(t))), verified), f.deps)
    expect(order).toEqual([8453, 143])
    expect(r.outcomes.map((o) => o.chainId)).toEqual([143, 8453])
  })

  test('a chain unreadable after the run makes the report not met, and a record step lists the intent', async () => {
    const f = start()
    f.fail.set(`143:${REMOTE}`, 'reread')
    const r = await runBackupPlan(planBackupOwner(targets, [safeRead([SIGNER]), safeRead([SIGNER], { nonce: 0n }), { kind: 'none' }], verified), f.deps)
    expect(r.outcomes.map((o) => o.state)).toEqual(['done', 'failed', 'recorded'])
    expect(r.report.meetsInvariant).toBe(false)
    expect(r.intents).toEqual([{ chainId: 1, safe: HOME, owners: [BACKUP, SIGNER] }])
  })
})

describe('deploymentOwnerTxs (#494)', () => {
  test('adds what the deployment lacks, last first, from nonce 0, so getOwners ends in the given order', () => {
    const txs = deploymentOwnerTxs(targets[2]!, [BACKUP, OTHER, SIGNER])
    expect(txs.map((t) => [t.adds, t.tx.nonce])).toEqual([
      [OTHER, 0n],
      [BACKUP, 1n],
    ])
    expect(txs[0]!.safeTxHash).toBe(hashTypedData(safeTxTypedData(HOME, 1, txs[0]!.tx)))
  })
  test('nothing for a Safe that follows the home or already matches; refuses an unreachable order', () => {
    expect(deploymentOwnerTxs({ ...targets[1]!, deployOwners: 'current' }, [BACKUP, SIGNER])).toEqual([])
    expect(deploymentOwnerTxs(targets[2]!, [SIGNER])).toEqual([])
    expect(() => deploymentOwnerTxs(targets[2]!, [SIGNER, BACKUP])).toThrow()
  })
})

// otto/mamoru#489: a device-bound passkey is a risk signal; it never changes whether the account meets the rule.
describe('passkeyRisk', () => {
  test('device-bound when the authenticator is not backup eligible, synced when it is, unknown until seen', () => {
    expect(passkeyRisk({ backupEligible: false, backedUp: false })).toBe('device-bound')
    expect(passkeyRisk({ backupEligible: true, backedUp: false })).toBe('synced')
    expect(passkeyRisk({ backupEligible: true, backedUp: true })).toBe('synced')
    expect(passkeyRisk(null)).toBe('unknown')
    expect(passkeyRisk(undefined)).toBe('unknown')
  })

  test('ownerReport carries it and the account-level verdict does not move', () => {
    const safe = '0x00000000000000000000000000000000000000aa' as const
    const target = [{ chainId: 8453, safe, role: 'home' as const }]
    const none = [{ kind: 'none' as const }]
    expect(ownerReport(target, none as never).passkeyRisk).toBe('unknown')
    const bound = ownerReport(target, none as never, undefined, undefined, { backupEligible: false, backedUp: false })
    const synced = ownerReport(target, none as never, undefined, undefined, { backupEligible: true, backedUp: true })
    expect(bound.passkeyRisk).toBe('device-bound')
    expect(synced.passkeyRisk).toBe('synced')
    expect(bound.meetsInvariant).toBe(synced.meetsInvariant)
    expect(ownerReportJson(bound).passkeyRisk).toBe('device-bound')
  })
})

describe('owner adds for a Safe deployed with fewer owners (#508)', () => {
  const S = getAddress(`0x${'5'.repeat(40)}`) as Address
  const B1 = getAddress(`0x${'b1'.repeat(20)}`) as Address
  const B2 = getAddress(`0x${'b2'.repeat(20)}`) as Address
  test('the missing leading owners, last-first (Safe puts a new owner first)', () => {
    expect(ownerAddsFor([B2, B1, S], [S])).toEqual([B1, B2])
    expect(ownerAddsFor([B2, B1, S], [B1, S])).toEqual([B2])
    expect(ownerAddsFor([S], [S])).toEqual([])
    // not reachable by adds alone: an owner removed or reordered
    expect(ownerAddsFor([B1], [S])).toBeNull()
    expect(ownerAddsFor([S, B1], [S])).toBeNull()
    expect(ownerAddsFor([S], [B1, S])).toBeNull()
  })

})

describe('#508: a Safe on another chain follows the home', () => {
  const home = [BACKUP, SIGNER]
  test('in sync, one add behind (the home\'s newest owner), further behind or other owners, not deployed, not read', () => {
    expect(followerState(safeRead([BACKUP, SIGNER]), home)).toEqual({ state: 'in-sync' })
    expect(followerState(safeRead([SIGNER]), home)).toEqual({ state: 'behind', add: BACKUP })
    expect(followerState(safeRead([SIGNER]), [OTHER, BACKUP, SIGNER])).toEqual({ state: 'diverged' })
    expect(followerState(safeRead([OTHER, SIGNER]), home)).toEqual({ state: 'diverged' })
    expect(followerState(safeRead([SIGNER, BACKUP]), home)).toEqual({ state: 'diverged' })
    expect(followerState({ kind: 'none' }, home)).toEqual({ state: 'not-deployed' })
    expect(followerState({ kind: 'unread', error: 'x' }, home)).toEqual({ state: 'unread', error: 'x' })
  })
  test('the follower\'s backup is the first of the home set; the plan then adds it alone', () => {
    const b = followerBackup(home)
    expect(b).toEqual({ kind: 'follow', address: BACKUP, verified: true })
    expect(() => followerBackup([SIGNER])).toThrow(BackupOwnerError)
    expect(() => followerBackup([SENTINEL, SIGNER])).toThrow(BackupOwnerError)
    const [step] = planBackupOwner([{ chainId: 143, safe: REMOTE, role: 'remote' }], [safeRead([SIGNER])], b).steps
    expect(step).toMatchObject({ kind: 'add', expectedOwners: home })
  })
})
