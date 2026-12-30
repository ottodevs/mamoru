// otto/mamoru#615: the team's Safes, real ones, as a guardian beside the recovery file, through the operator's relays
// (GuardianRelay, GuardianRecoveryRelay) on forks of Base, Ethereum and Monad, against the deployed Safe, factory and module.
//
// 1. The one of beta is created by its first signer at the same address on the three networks, and reads back as one Mamoru may
//    offer. An account that has its file gets it by name, with one approval of its passkey. That signer alone opens a recovery, and
//    the passkey cancels it.
// 2. The first signer adds the second one with the transaction the script prints. The operator says the Safe is not as it should be
//    until it has the configuration of after, and nobody new gets it meanwhile. The account signs nothing and still has it. One
//    of the two opens nothing any more; one that was already waiting goes on, and the passkey cancels it.
//    The one for every account is created with the two: an account that has its file gets it by name, one with neither gets both
//    in one approval, one guardian is enough, and one of the two people alone opens nothing. Once the two leave it to one of them it
//    is no way back that anything counts on, and it can go.
// 3. The file alone opens a recovery and it finishes after the wait; the passkey cancels one.
// 4. Both people of the team open one with no file; one of the two cannot; the passkey cancels it, and one that is not cancelled
//    finishes. Mamoru has no relay for this yet: the call is sent as anybody could send it, and the operator's watch reports it.
// 5. One waiting recovery of either stops the other from opening its own, until a passkey cancels it or it finishes; the file and
//    the team together replace it, and the wait starts again.
// 6. The passkey removes the team's Safe: the file stays, still enough alone, and the team opens nothing any more.
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_RECOVERY_FORK=1 bun test apps/mamoru-operator/test/guardian-team-fork.test.ts
// RPC: BASE_FORK_RPC_URL, L1_RPC_URL, MONAD_RPC_URL (public nodes when unset). Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { BaseError, concat, createWalletClient, encodeFunctionData, http, isAddressEqual, parseEther, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { AccountContext, Address } from '@mamoru/domain'
import { POLICIES } from '@mamoru/policy'
import { address, safeAbi } from '@mamoru/registry'
import { backupOwnerChallenge, safeTxHashOf } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, recoveryHash, recoveryTypedData, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { finalizeToPasskeyCall, recoveryPasskeyOwner, recoveryRequestMessage, requestToPasskeyCall } from '@mamoru/account/guardian/recovery'
import { execTransactionData, webAuthnSigner } from '@mamoru/account/safe'
import { SIGNER_FACTORY } from '@mamoru/account/passkey-owner'
import { grownTeamSafe, readTeamSafe, teamSafe, teamSafeFor, teamSafeIds, type TeamSafes } from '@mamoru/account/team-safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { factorySpec, planFactory } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GUARDIAN_CHANGE_GAS, GuardianRelay } from '../src/guardian.ts'
import { GuardianRecoveryRelay, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { Operator, type OperatorConfig } from '../src/operator.ts'
import type { Relayer } from '../src/relayer.ts'
import type { AccountState, StateStore } from '../src/state.ts'
import { TeamSafeReads } from '../src/team-safe.ts'
import { approve, coordinates, FORK_BASE, FORK_ETHEREUM, FORK_MONAD, startFork, type Fork } from './recovery-fork-world.ts'

const RUN = process.env.MAMORU_GUARDIAN_RECOVERY_FORK === '1'
const LONG = 600_000
const WAIT = 7 * 86_400
const DOMAIN = 'app.mamoru.lol'
// Synthetic keys: nobody's.
const people = [privateKeyToAccount(`0x${'5a7e01'.padStart(64, '0')}`), privateKeyToAccount(`0x${'5a7e02'.padStart(64, '0')}`)] as const
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const ONE = teamSafe([people[0].address])
const GROWN = grownTeamSafe(ONE, people[1].address)
const TEAM = GROWN.safe
/** The one for every account, created with the two. */
const PAIR = teamSafe(people.map((p) => p.address))
/** What the environment says before and after the one of beta grows. */
const [before, after]: [TeamSafes, TeamSafes] = [{ current: null, beta: ONE, former: [] }, { current: null, beta: TEAM, former: [] }]

for (const chain of [FORK_BASE, FORK_ETHEREUM, FORK_MONAD]) {
  describe.skipIf(!RUN)(`the team's Safe as a guardian on a ${chain.name} fork (#615)`, () => {
    const live = new SoftwarePasskey(PASSKEY_SCALARS.a1)
    const fresh = new SoftwarePasskey(PASSKEY_SCALARS.a2)
    const owner = recoveryPasskeyOwner(fresh.x, fresh.y, chain.registry)
    const SIGNER = address('SafeWebAuthnSharedSigner', chain.registry)
    let fork: Fork
    let guardian: GuardianRelay
    let recovery: GuardianRecoveryRelay
    let reads: TeamSafeReads
    let alerts: string[] = []
    /** The operator with that configuration, its first read of the Safe done. */
    const start = async (teams: TeamSafes) => {
      const deps = { chainId: fork.chainId, registry: chain.registry, client: fork.pc, relayer: () => fork.relayer, send: fork.send, blocks: fork.blocks, witnesses: () => 'none' as const }
      alerts = []
      reads = new TeamSafeReads(teams, [{ chainId: fork.chainId, client: fork.pc, registry: chain.registry }], (t) => void alerts.push(t))
      reads.compare(teamSafeIds(teams))
      guardian = new GuardianRelay({ ...deps, send: (tx, onSigned) => (chain === FORK_ETHEREUM ? fork.capped(GUARDIAN_CHANGE_GAS) : fork.send)(tx, onSigned), team: reads })
      recovery = new GuardianRecoveryRelay({ ...deps, teamSafes: teams })
      await reads.read()
    }
    /** What the account is told of the team once the Safe was read again. */
    const told = async (at = safe) => {
      await reads.read()
      const s = await guardian.status(account(at))
      if (s.state !== 'deployed') throw new Error(s.state)
      return { ...s.team, independent: s.guardiansIndependent }
    }
    /** Created with its file, as onboarding does. */
    let safe: Address
    let n = 0

    /** An account of the trial with its file on record, which `safe` has from its creation. `trial` false: any other. */
    const account = (at = safe, trial = true) => ({ accountKey: `team-${chain.name}`, safe: at, team: teamSafeFor(reads.safes, { beta: trial, named: trial }) ?? undefined, file: file.address as Address, webauthn: webAuthnSigner(live.x, live.y, chain.registry) })
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'ok',
        (e: unknown) => (e instanceof BackupOwnerRefusal ? e.code : Promise.reject(e)),
      )
    const fileProof = async (at: Address) => {
      const nonce = `fork-challenge-615-${++n}`.padEnd(28, 'x')
      const issuedAt = new Date().toISOString()
      const message = backupOwnerChallenge({ account: at, backup: file.address, nonce, issuedAt })
      return { guardian: file.address, nonce, issuedAt, proof: { kind: 'recovery-file', address: file.address, message, signature: await file.signMessage({ message }) } }
    }
    const byFile = async (): Promise<RecoveryRecord> => {
      const nonce = `fork-nonce-615-${++n}`.padEnd(24, 'x')
      const issuedAt = new Date().toISOString()
      const message = recoveryRequestMessage({ domain: DOMAIN, account: safe, guardian: file.address, newOwner: owner.address, chainIds: [fork.chainId], waitSeconds: WAIT, nonce, issuedAt })
      const t = await recovery.prepare(account(), { guardian: file.address, newPasskey: coordinates(fresh), proof: { message, signature: await file.signMessage({ message }) }, nonce, issuedAt, domain: DOMAIN })
      const signature = await file.signTypedData(recoveryTypedData({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce: BigInt(t.recoveryNonce), module: RECOVERY_MODULE }))
      return (await recovery.request(account(), { prepareId: t.prepareId, signature }, () => {})).record
    }
    /** What the people of the team sign in their Safe: a Safe message with the module's own hash, in the order of its owners. */
    const teamSigned = async (who: readonly (typeof people)[number][], nonce: bigint, by = TEAM.address, of = safe): Promise<Hex> => {
      const message = recoveryHash({ chainId: fork.chainId, safe: of, newOwners: [owner.address], nonce, module: RECOVERY_MODULE })
      const signed = await Promise.all(
        [...who]
          .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1))
          .map((p) => p.signTypedData({ domain: { chainId: fork.chainId, verifyingContract: by }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message } })),
      )
      return concat(signed)
    }
    const fileSigned = (nonce: bigint) => file.signTypedData(recoveryTypedData({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce, module: RECOVERY_MODULE }))
    const request = async (guardian: Address, signature: (nonce: bigint) => Promise<Hex>, of = safe): Promise<{ to: Address; data: Hex }> => {
      const r = await fork.read(of)
      return requestToPasskeyCall({ chainId: fork.chainId, safe: of, owner, guardian, signature: await signature(r.recoveryNonce), guardians: r.guardians, nonce: r.recoveryNonce, module: RECOVERY_MODULE, registry: chain.registry })
    }
    const byTeam = (who: readonly (typeof people)[number][]) => request(TEAM.address, (nonce) => teamSigned(who, nonce))
    /** The module's own call with these approvals, sorted by who gives them as it asks. */
    const approvedBy = (approvals: { signer: Address; signature: Hex }[]) => ({
      to: RECOVERY_MODULE,
      data: encodeFunctionData({ abi: socialRecoveryModuleAbi, functionName: 'multiConfirmRecovery', args: [safe, [owner.address], 1n, approvals.sort((a, b) => (a.signer.toLowerCase() < b.signer.toLowerCase() ? -1 : 1)), true] }),
    })
    /** What the chain does with it: `ok`, or that it reverts. A node that fails to answer is neither, and throws. */
    const simulated = (tx: { to: Address; data: Hex }) =>
      fork.pc.call({ account: fork.relayer, ...tx }).then(
        () => 'ok',
        (e: unknown) => {
          const said = e instanceof BaseError ? `${e.message} ${e.details}` : ''
          if (!/revert/i.test(said)) throw e
          return 'reverts'
        },
      )
    /** Why the module refuses its own call, in its words. */
    const why = (tx: { to: Address; data: Hex }) => fork.pc.call({ account: fork.relayer, ...tx }).then(() => 'ok', (e: unknown) => (/SM: [^"\n.]*/.exec(e instanceof BaseError ? `${e.details}\n${e.message}` : '') ?? [String(e)])[0]!.trim())
    /** This network's operator with the account in its store, for its watch. The fork's blocks are few: one on each side of what it asks the module. */
    const watching = () => {
      const { safe: at, ...a } = account()
      const ctx = { accountKey: a.accountKey, chainId: fork.chainId, address: at, owners: [SIGNER], saltNonce: '1', passkey: { credentialId: 'c', x: '0x01', y: '0x02' }, guardian: file.address } as unknown as AccountContext
      const acc = { accountKey: a.accountKey, ctx, trusted: true, active: false, grants: [], revoked: [], managedTokenIds: [], depositsAfter: '0', historyFromBlock: '0', epoch: 0, ops: [], seq: 0 } as AccountState
      const cfg = { chainId: fork.chainId, registry: chain.registry, live: true, policy: POLICIES['conservador-live-v2']!, opsFlags: () => ({}), opsScopedFlags: () => ({}), teamSafe: reads, blockTimeMs: 300_000 } as unknown as OperatorConfig
      return new Operator(cfg, fork.pc, { address: fork.relayer } as unknown as Relayer, { state: { accounts: { [a.accountKey]: acc } }, save: () => {} } as unknown as StateStore)
    }
    /** One pass of it more: how each request stands, oldest first, by the events the module itself wrote. */
    const pass = async (op: Operator) => (await op.tickRecoveryWatch(), op.recoveriesView().requests.map((r) => r.status))
    const cancel = async () => {
      const c = await guardian.prepareCancel(account())
      expect((await guardian.submit(account(), 'cancel', approve(live, c))).status).toMatchObject({ request: null })
      expect(await fork.read(safe)).toMatchObject({ owners: [SIGNER], request: null })
    }
    const both = [file.address.toLowerCase(), TEAM.address.toLowerCase()].sort()
    const guardiansOf = async (at: Address) => {
      const r = await fork.read(at)
      return [r.guardians.map((g) => g.toLowerCase()).sort(), r.guardianThreshold]
    }

    beforeAll(async () => {
      fork = await startFork(chain)
      // Monad has no passkey factory yet: replayed as `monad:deploy-webauthn-factory` does on mainnet.
      for (const step of planFactory(factorySpec(), ((await fork.pc.getCode({ address: SIGNER_FACTORY })) ?? '0x') as Hex).steps) expect((await fork.send(step)).receipt.status).toBe('success')
      safe = await fork.createAccount(live, 0x615bn, file.address)
      expect(await guardiansOf(safe)).toEqual([[both.find((g) => g === file.address.toLowerCase())!], 1n])
    }, LONG)
    afterAll(() => fork?.stop())

    test(
      'not there yet: nobody can ask for it. Created by its first signer it is the Safe it should be, and an account takes it with one approval; that signer alone opens a recovery, and the passkey cancels it',
      async () => {
        const node = fork.pc
        expect(await readTeamSafe(node, ONE, chain.registry)).toMatchObject({ kind: 'none' })
        await start(before)
        expect(alerts).toEqual([expect.stringContaining('nothing is there')])
        expect(await told()).toMatchObject({ offered: false, on: false })
        expect(await code(guardian.prepareSetup(account(), { team: true }))).toBe('TEAM_NOT_SAFE')
        expect((await fork.send(ONE.create)).receipt.status).toBe('success')
        expect(await readTeamSafe(node, ONE, chain.registry)).toMatchObject({ kind: 'ok' })
        // The same address with somebody else in it is not theirs, and nor is what it will be later.
        expect(await readTeamSafe(node, { ...ONE, owners: [people[1].address] }, chain.registry)).toMatchObject({ kind: 'other' })
        expect(await readTeamSafe(node, TEAM, chain.registry)).toMatchObject({ kind: 'other' })
        expect(await told()).toMatchObject({ offered: true, address: TEAM.address.toLowerCase(), on: false })
        expect(alerts).toHaveLength(2)

        const p = await guardian.prepareSetup(account(), { team: true })
        expect(p).toMatchObject({ action: 'setup', guardians: [TEAM.address], enables: false })
        expect((await guardian.submit(account(), 'setup', approve(live, p))).status).toMatchObject({ guardianThreshold: '1', owners: [SIGNER.toLowerCase()], threshold: '1' })
        expect(await guardiansOf(safe)).toEqual([both, 1n])
        expect(await told()).toMatchObject({ offered: false, on: true, independent: true })

        expect(await simulated(await byTeam([people[1]]))).toBe('reverts')
        expect((await fork.send(await byTeam([people[0]]))).receipt.status).toBe('success')
        expect((await fork.read(safe)).request).toMatchObject({ newOwners: [owner.address], newThreshold: 1n })
        await cancel()
      },
      LONG,
    )

    test(
      'it grows to two with the printed transaction: "not as it should be" until the configuration says so too, and then the account has it with nothing signed; one of the two opens nothing any more',
      async () => {
        // One that the first signer opened alone waits meanwhile.
        expect((await fork.send(await byTeam([people[0]]))).receipt.status).toBe('success')
        const waits = (await fork.read(safe)).request
        const nonce = await fork.pc.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' })
        const fresh = await fork.createAccount(live, 0x615dn, file.address)

        // The configuration first: the chain is behind it.
        await start(after)
        expect(alerts).toEqual([expect.stringContaining('it is 1 of 1 with 0 transactions sent, and it should be 2 of 2 with 1 transaction sent')])
        // The file beside it is a way back on its own, whatever the team's Safe is.
        expect([await told(), await told(fresh)]).toMatchObject([{ offered: false, on: true, independent: true }, { offered: false, on: false }])
        await start(before)

        // Nobody else can send it as their own, and the first signer sends it from their own wallet.
        expect(await simulated(GROWN.send)).toBe('reverts')
        await fork.rpc('anvil_setBalance', [people[0].address, `0x${parseEther('1').toString(16)}`])
        const own = createWalletClient({ account: people[0], transport: http(fork.url, { timeout: 120_000 }) })
        const req = await own.prepareTransactionRequest({ to: GROWN.send.to, data: GROWN.send.data, chain: null, type: 'eip1559' })
        const hash = await fork.pc.sendRawTransaction({ serializedTransaction: await people[0].signTransaction({ ...(req as object), chainId: fork.chainId } as never) })
        expect((await fork.pc.waitForTransactionReceipt({ hash })).status).toBe('success')

        // The chain first: this operator still has the configuration of before.
        expect(await told()).toMatchObject({ offered: false, on: true, independent: true })
        expect(alerts).toEqual([expect.stringContaining('it is 2 of 2 with 1 transaction sent, and it should be 1 of 1 with 0 transactions sent: something was sent that this configuration does not know of')])
        expect(await told(fresh)).toMatchObject({ offered: false, on: false })
        expect(await code(guardian.prepareSetup(account(fresh), { team: true }))).toBe('TEAM_NOT_SAFE')

        await start(after)
        expect(alerts).toEqual([])
        expect([await told(), await told(fresh)]).toMatchObject([{ offered: false, on: true, address: TEAM.address.toLowerCase(), independent: true }, { offered: true }])
        // Nothing of the account moved, nor the recovery that waited, which its passkey cancels as any other.
        expect(await fork.pc.readContract({ address: safe, abi: safeAbi, functionName: 'nonce' })).toBe(nonce)
        expect([await guardiansOf(safe), (await fork.read(safe)).request]).toEqual([[both, 1n], waits])
        await cancel()
        for (const who of people) expect(await simulated(await byTeam([who]))).toBe('reverts')
        expect(await simulated(await byTeam(people))).toBe('ok')
      },
      LONG,
    )

    test(
      'the one created with the two is for every account: one that has its file gets it by name, one with neither gets both in one approval, and one of the two people opens nothing',
      async () => {
        await start({ ...after, current: PAIR })
        expect(alerts).toEqual([expect.stringContaining('nothing is there')])
        const filed = await fork.createAccount(live, 0x615en, file.address)
        // An account of production is offered this one and never the other.
        expect([account(filed, false).team, account(filed).team]).toEqual([PAIR, TEAM])
        expect(await code(guardian.prepareSetup(account(filed, false), { team: true }))).toBe('TEAM_NOT_SAFE')
        expect((await fork.send(PAIR.create)).receipt.status).toBe('success')
        await reads.read()
        expect(alerts).toHaveLength(2)
        const p = await guardian.prepareSetup(account(filed, false), { team: true })
        expect(p).toMatchObject({ action: 'setup', guardians: [PAIR.address], enables: false })
        await guardian.submit(account(filed, false), 'setup', approve(live, p))
        const now = [file.address.toLowerCase(), PAIR.address.toLowerCase()].sort()
        expect(await guardiansOf(filed)).toEqual([now, 1n])
        expect(await code(guardian.prepareSetup(account(filed, false), { team: true }))).toBe('GUARDIAN_PRESENT')
        expect(await guardian.status(account(filed, false))).toMatchObject({ team: { offered: false, on: true }, guardiansIndependent: true, methods: { recovery: 2 } })
        const by = (who: readonly (typeof people)[number][]) => request(PAIR.address, (nonce) => teamSigned(who, nonce, PAIR.address, filed), filed)
        for (const who of [[people[0]], [people[1]], [people[0], people[0]]]) expect(await simulated(await by(who))).toBe('reverts')
        expect(await simulated(await by(people))).toBe('ok')

        const bare = await fork.createAccount(live, 0x615cn)
        const q = await guardian.prepareSetup(account(bare, false), { team: true, ...(await fileProof(bare)) })
        expect(q).toMatchObject({ guardians: [file.address, PAIR.address], enables: true })
        await guardian.submit(account(bare, false), 'setup', approve(live, q))
        expect(await guardiansOf(bare)).toEqual([now, 1n])

        // Then its two people leave it to the first of them. Nothing of the accounts moved: from the next read on it is no way back.
        expect(await told(filed)).toMatchObject({ on: true, keys: 2, independent: true })
        const [owners, data] = [PAIR.owners, (prev: Address) => encodeFunctionData({ abi: safeAbi, functionName: 'removeOwner', args: [prev, people[1].address, 1n] })]
        const leaves = { to: PAIR.address, value: 0n, data: data(isAddressEqual(owners[1]!, people[1].address) ? owners[0]! : '0x0000000000000000000000000000000000000001'), operation: 0 as const, nonce: 0n }
        const signed = await Promise.all(owners.map((o) => people.find((p) => isAddressEqual(p.address, o))!.sign({ hash: safeTxHashOf(PAIR.address, fork.chainId, leaves) })))
        expect((await fork.send({ to: PAIR.address, data: execTransactionData(leaves, concat(signed)) })).receipt.status).toBe('success')
        expect(await simulated(await by([people[0]]))).toBe('ok')
        expect(await told(filed)).toMatchObject({ on: true, keys: 1, independent: true })
        expect(alerts.at(-1)).toContain('it is 1 of 1 with 1 transaction sent, and it should be 2 of 2 with 0 transactions sent')
        expect(await guardian.status(account(filed, false))).toMatchObject({ uncountedGuardians: [PAIR.address.toLowerCase()], methods: { recovery: 1, ok: true } })
        expect(await code(guardian.prepareRemove(account(filed, false), { guardian: file.address }))).toBe('GUARDIAN_LAST_METHOD')
        const gone = await guardian.prepareRemove(account(filed, false), { guardian: PAIR.address })
        await guardian.submit(account(filed, false), 'remove', approve(live, gone))
        expect(await guardiansOf(filed)).toEqual([[file.address.toLowerCase()], 1n])
      },
      LONG,
    )

    test(
      'the file alone opens one: the passkey cancels it; the next one finishes, and both are still guardians',
      async () => {
        const first = await byFile()
        await cancel()
        expect(await recovery.advance(first)).toMatchObject({ kind: 'seen', seen: { kind: 'cancelled' } })
        const point = await fork.rpc('evm_snapshot')
        const rec = await byFile()
        await fork.warp(WAIT)
        expect(await recovery.advance(rec)).toMatchObject({ kind: 'seen', seen: { kind: 'done', owners: [owner.address] } })
        expect(await fork.read(safe)).toMatchObject({ owners: [owner.address], threshold: 1n })
        expect(await guardiansOf(safe)).toEqual([both, 1n])
        expect(await fork.rpc('evm_revert', [point])).toBe(true)
      },
      LONG,
    )

    test(
      'the team alone opens one, with both people and never with one: the passkey cancels it; the next one finishes',
      async () => {
        for (const who of [[people[0]], [people[1]], [people[0], people[0]]]) expect(await simulated(await byTeam(who))).toBe('reverts')
        expect((await fork.send(await byTeam(people))).receipt.status).toBe('success')
        expect((await fork.read(safe)).request).toMatchObject({ newOwners: [owner.address], newThreshold: 1n })
        // The watch tells its owner of it, as of one that nobody asked Mamoru for.
        const seen = watching()
        await seen.tickRecoveryWatch()
        expect(seen.recoveriesView().requests).toEqual([expect.objectContaining({ safe, module: RECOVERY_MODULE, newOwners: [owner.address], status: 'pending', ours: false })])
        // Not before the wait is over.
        const finalize = finalizeToPasskeyCall(safe, RECOVERY_MODULE, owner, chain.registry)
        expect(await simulated(finalize)).toBe('reverts')
        await cancel()
        expect(await pass(seen)).toEqual(['cancelled'])
        const point = await fork.rpc('evm_snapshot')
        // Not in the second of the first one: two that are due at the same one, for the same owner, are one request to the watch.
        await fork.warp(5)
        expect((await fork.send(await byTeam(people))).receipt.status).toBe('success')
        expect(await pass(seen)).toEqual(['cancelled', 'pending'])
        await fork.warp(WAIT)
        expect((await fork.send(finalize)).receipt.status).toBe('success')
        expect(await pass(seen)).toEqual(['cancelled', 'finalized'])
        expect(await fork.read(safe)).toMatchObject({ owners: [owner.address], threshold: 1n, request: null })
        expect(await guardiansOf(safe)).toEqual([both, 1n])
        expect(await fork.rpc('evm_revert', [point])).toBe(true)
      },
      LONG,
    )

    test(
      'one that waits, of either, stops the other from opening its own: only both together replace it, and the wait starts again',
      async () => {
        const nonce = async () => (await fork.read(safe)).recoveryNonce
        const one = { file: async (at: bigint) => ({ signer: file.address as Address, signature: await fileSigned(at) }), team: async (at: bigint) => ({ signer: TEAM.address, signature: await teamSigned(people, at) }) }
        for (const [first, second] of [['team', 'file'], ['file', 'team']] as const) {
          const point = await fork.rpc('evm_snapshot')
          expect((await fork.send(approvedBy([await one[first](await nonce())]))).receipt.status).toBe('success')
          const waits = (await fork.read(safe)).request!
          expect(waits).toMatchObject({ approvals: 1n })
          const seen = watching()
          expect(await pass(seen)).toEqual(['pending'])
          expect(await why(approvedBy([await one[second](await nonce())]))).toBe('SM: not enough approvals for replacement')
          // Nor does the relay prepare one for the file.
          expect(await code(byFile())).toBe('RECOVERY_PENDING')
          await fork.warp(86_400)
          expect((await fork.send(approvedBy([await one.file(await nonce()), await one.team(await nonce())]))).receipt.status).toBe('success')
          const after = (await fork.read(safe)).request!
          expect([after.approvals, after.executeAfter - waits.executeAfter >= 86_400n]).toEqual([2n, true])
          // The one that was replaced is over, and the module says so of it.
          expect(await pass(seen)).toEqual(['cancelled', 'pending'])
          // The passkey stops this one as any other, and then either can open its own.
          await cancel()
          expect(await pass(seen)).toEqual(['cancelled', 'cancelled'])
          expect(await simulated(approvedBy([await one[second](await nonce())]))).toBe('ok')
          expect(await fork.rpc('evm_revert', [point])).toBe(true)
        }
      },
      LONG,
    )

    test(
      'the passkey removes the team: the file stays and is still enough, and the team opens nothing',
      async () => {
        const request = await byTeam(people)
        const p = await guardian.prepareRemove(account(), { guardian: TEAM.address })
        expect(p).toMatchObject({ action: 'remove', guardian: TEAM.address, remaining: '1' })
        await guardian.submit(account(), 'remove', approve(live, p))
        expect(await guardiansOf(safe)).toEqual([[file.address.toLowerCase()], 1n])
        expect(await simulated(request)).toBe('reverts')
        expect((await byFile()).state).toBe('waiting')
        await cancel()
      },
      LONG,
    )
  })
}
