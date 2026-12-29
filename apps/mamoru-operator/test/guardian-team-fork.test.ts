// otto/mamoru#615: the team's Safe, a real 2-of-2, as a guardian beside the recovery file, through the operator's relays
// (GuardianRelay, GuardianRecoveryRelay) on forks of Base, Ethereum and Monad, against the deployed Safe, factory and module.
//
// 1. The Safe is created from its two signers at the same address on the three networks, and reads back as one Mamoru may offer.
// 2. An account that has its file gets the team's Safe by name, with one approval of its passkey: both are guardians and one is
//    enough. An account with neither gets both in one approval.
// 3. The file alone opens a recovery and it finishes after the wait; the passkey cancels one.
// 4. Both people of the team open one with no file; one of the two cannot; the passkey cancels it, and one that is not cancelled
//    finishes. Mamoru has no relay for this yet: the call is sent as anybody could send it.
// 5. One waiting recovery of either stops the other from opening its own, until a passkey cancels it or it finishes; the file and
//    the team together replace it, and the wait starts again.
// 6. The passkey removes the team's Safe: the file stays, still enough alone, and the team opens nothing any more.
//
// Not part of `bun test` by default (needs anvil and RPCs). Run:
//   PATH=$HOME/.foundry/bin:$PATH MAMORU_GUARDIAN_RECOVERY_FORK=1 bun test apps/mamoru-operator/test/guardian-team-fork.test.ts
// RPC: BASE_FORK_RPC_URL, L1_RPC_URL, MONAD_RPC_URL (public nodes when unset). Nothing is broadcast but to the local anvil.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { BaseError, concat, encodeFunctionData, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address } from '@mamoru/domain'
import { address } from '@mamoru/registry'
import { backupOwnerChallenge } from '@mamoru/account/backup-owner'
import { RECOVERY_MODULE, recoveryHash, recoveryTypedData, socialRecoveryModuleAbi } from '@mamoru/account/guardian'
import { finalizeToPasskeyCall, recoveryPasskeyOwner, recoveryRequestMessage, requestToPasskeyCall } from '@mamoru/account/guardian/recovery'
import { webAuthnSigner } from '@mamoru/account/safe'
import { SIGNER_FACTORY } from '@mamoru/account/passkey-owner'
import { readTeamSafe, teamSafe, type TeamSafeClient } from '@mamoru/account/team-safe'
import { PASSKEY_SCALARS, SoftwarePasskey } from '../../../packages/scenarios/webauthn/index.ts'
import { factorySpec, planFactory } from '../../../packages/scenarios/monad/webauthn-factory.ts'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRelay } from '../src/guardian.ts'
import { GuardianRecoveryRelay, type RecoveryRecord } from '../src/guardian-recovery.ts'
import { TeamSafeReads } from '../src/team-safe.ts'
import { approve, coordinates, FORK_BASE, FORK_ETHEREUM, FORK_MONAD, startFork, type Fork } from './recovery-fork-world.ts'

const RUN = process.env.MAMORU_GUARDIAN_RECOVERY_FORK === '1'
const LONG = 600_000
const WAIT = 7 * 86_400
const DOMAIN = 'app.mamoru.lol'
// Synthetic keys: nobody's.
const people = [privateKeyToAccount(`0x${'5a7e01'.padStart(64, '0')}`), privateKeyToAccount(`0x${'5a7e02'.padStart(64, '0')}`)] as const
const file = privateKeyToAccount('0x3b1f7c9e2d5a4f60c8e9b2a17d4c6e5f0a9b8c7d6e5f4a3b2c1d0e9f8a7b6c5d')
const TEAM = teamSafe(people.map((p) => p.address))
const teams = { current: TEAM, former: [] }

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
    const alerts: string[] = []
    /** Created with its file, as onboarding does. */
    let safe: Address
    let n = 0

    /** The account with its file on record, which `safe` has from its creation. */
    const account = (at = safe) => ({ accountKey: `team-${chain.name}`, safe: at, file: file.address as Address, webauthn: webAuthnSigner(live.x, live.y, chain.registry) })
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
    const teamSigned = async (who: readonly (typeof people)[number][], nonce: bigint): Promise<Hex> => {
      const message = recoveryHash({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce, module: RECOVERY_MODULE })
      const signed = await Promise.all(
        [...who]
          .sort((a, b) => (a.address.toLowerCase() < b.address.toLowerCase() ? -1 : 1))
          .map((p) => p.signTypedData({ domain: { chainId: fork.chainId, verifyingContract: TEAM.address }, types: { SafeMessage: [{ name: 'message', type: 'bytes' }] }, primaryType: 'SafeMessage', message: { message } })),
      )
      return concat(signed)
    }
    const fileSigned = (nonce: bigint) => file.signTypedData(recoveryTypedData({ chainId: fork.chainId, safe, newOwners: [owner.address], nonce, module: RECOVERY_MODULE }))
    const request = async (guardian: Address, signature: (nonce: bigint) => Promise<Hex>): Promise<{ to: Address; data: Hex }> => {
      const r = await fork.read(safe)
      return requestToPasskeyCall({ chainId: fork.chainId, safe, owner, guardian, signature: await signature(r.recoveryNonce), guardians: r.guardians, nonce: r.recoveryNonce, module: RECOVERY_MODULE, registry: chain.registry })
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
      const deps = { chainId: fork.chainId, registry: chain.registry, client: fork.pc, relayer: () => fork.relayer, send: fork.send, witnesses: () => 'none' as const }
      reads = new TeamSafeReads(teams, [{ chainId: fork.chainId, client: fork.pc, registry: chain.registry }], (t) => void alerts.push(t))
      guardian = new GuardianRelay({ ...deps, team: reads })
      recovery = new GuardianRecoveryRelay({ ...deps, teamSafes: teams })
      // Monad has no passkey factory yet: replayed as `monad:deploy-webauthn-factory` does on mainnet.
      for (const step of planFactory(factorySpec(), ((await fork.pc.getCode({ address: SIGNER_FACTORY })) ?? '0x') as Hex).steps) expect((await fork.send(step)).receipt.status).toBe('success')
      safe = await fork.createAccount(live, 0x615bn, file.address)
      expect(await guardiansOf(safe)).toEqual([[both.find((g) => g === file.address.toLowerCase())!], 1n])
    }, LONG)
    afterAll(() => fork?.stop())

    test(
      'not there yet: nobody can ask for it. Created from its two signers, it is at the one address, and is the Safe it should be',
      async () => {
        expect(await readTeamSafe(fork.pc as unknown as TeamSafeClient, TEAM, chain.registry)).toEqual({ kind: 'none' })
        await reads.read()
        expect(alerts).toEqual([expect.stringContaining('nothing is there')])
        expect(await guardian.status(account())).toMatchObject({ team: { offered: false, on: false } })
        expect(await code(guardian.prepareSetup(account(), { team: true }))).toBe('TEAM_NOT_SAFE')
        // Whoever is named first, and whatever the network.
        expect(teamSafe([people[1].address, people[0].address], 0n, chain.registry)).toEqual(TEAM)
        expect((await fork.send(TEAM.create)).receipt.status).toBe('success')
        expect(await readTeamSafe(fork.pc as unknown as TeamSafeClient, TEAM, chain.registry)).toEqual({ kind: 'ok' })
        // The same address for two other people is not theirs.
        expect(await readTeamSafe(fork.pc as unknown as TeamSafeClient, { ...TEAM, owners: [people[0].address, file.address] }, chain.registry)).toMatchObject({ kind: 'other' })
        await reads.read()
        expect(alerts).toHaveLength(2)
        expect(await guardian.status(account())).toMatchObject({ team: { offered: true, address: TEAM.address.toLowerCase(), on: false } })
      },
      LONG,
    )

    test(
      'an account that has its file gets it by name, with one approval; one with neither gets both in one; one guardian is enough',
      async () => {
        const p = await guardian.prepareSetup(account(), { team: true })
        expect(p).toMatchObject({ action: 'setup', guardians: [TEAM.address], enables: false })
        expect((await guardian.submit(account(), 'setup', approve(live, p))).status).toMatchObject({ guardianThreshold: '1', owners: [SIGNER.toLowerCase()], threshold: '1' })
        expect(await guardiansOf(safe)).toEqual([both, 1n])
        expect(await code(guardian.prepareSetup(account(), { team: true }))).toBe('GUARDIAN_PRESENT')
        expect(await guardian.status(account())).toMatchObject({ team: { offered: false, on: true }, guardiansIndependent: true, methods: { recovery: 2 } })

        const bare = await fork.createAccount(live, 0x615cn)
        const q = await guardian.prepareSetup(account(bare), { team: true, ...(await fileProof(bare)) })
        expect(q).toMatchObject({ guardians: [file.address, TEAM.address], enables: true })
        await guardian.submit(account(bare), 'setup', approve(live, q))
        expect(await guardiansOf(bare)).toEqual([both, 1n])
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
        // Not before the wait is over.
        const finalize = finalizeToPasskeyCall(safe, RECOVERY_MODULE, owner, chain.registry)
        expect(await simulated(finalize)).toBe('reverts')
        await cancel()
        const point = await fork.rpc('evm_snapshot')
        expect((await fork.send(await byTeam(people))).receipt.status).toBe('success')
        await fork.warp(WAIT)
        expect((await fork.send(finalize)).receipt.status).toBe('success')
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
          expect(await why(approvedBy([await one[second](await nonce())]))).toBe('SM: not enough approvals for replacement')
          // Nor does the relay prepare one for the file.
          expect(await code(byFile())).toBe('RECOVERY_PENDING')
          await fork.warp(86_400)
          expect((await fork.send(approvedBy([await one.file(await nonce()), await one.team(await nonce())]))).receipt.status).toBe('success')
          const after = (await fork.read(safe)).request!
          expect([after.approvals, after.executeAfter - waits.executeAfter >= 86_400n]).toEqual([2n, true])
          // The passkey stops this one as any other, and then either can open its own.
          await cancel()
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
