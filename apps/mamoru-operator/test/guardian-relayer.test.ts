// otto/mamoru#615: the guardian relay over the operator's own Relayer: what is refused once a transaction is signed never leaves, what
// it says of the send is what became of it, and the nonce of one that did not leave is the next one's.
import { describe, expect, test } from 'bun:test'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry } from '@mamoru/registry'
import { RECOVERY_MODULE } from '@mamoru/account/guardian'
import { BackupOwnerRefusal } from '../src/backup-owner.ts'
import { GuardianRelay, type GuardianRelayDeps } from '../src/guardian.ts'
import { account, file, live, SAFE, TEAM, TEAM_SAFE, world } from './guardian-world.ts'
import { rawNode } from './raw-node.ts'
import { approve } from './recovery-fork-world.ts'

const FILE = file.address as Address
const NOT_SENT = /not sent/

describe('a removal over the real relayer (#615)', () => {
  /** The file is removed from an account with one passkey that the team's Safe can recover too. `during`: what happens while the relayer reads. */
  const remove = async (o: { during?: (w: ReturnType<typeof world>) => Promise<void>; takes?: boolean; onSend?: () => void }) => {
    const chain = rawNode()
    try {
      const w = world({ registry: baseRegistry, owners: [address('SafeWebAuthnSharedSigner', baseRegistry)], teams: { current: TEAM_SAFE, beta: null, former: [] }, held: { [RECOVERY_MODULE]: { guardians: [FILE, TEAM], threshold: 1n } } })
      const guardian = new GuardianRelay({ ...(w.guardian as unknown as { deps: GuardianRelayDeps }).deps, send: chain.send })
      await w.teams!.read()
      const p = await guardian.prepareRemove(account, { guardian: FILE })
      Object.assign(chain.node, { reading: () => o.during?.(w), takes: o.takes ?? true })
      const e = await guardian.submit(account, 'remove', approve(live, p), o.onSend).then(() => ({ code: 'ok', message: '' }), (e: { code: string; message: string }) => e)
      const left = [...chain.raw]
      Object.assign(chain.node, { reading: async () => {}, takes: true })
      await chain.send({ to: SAFE, data: '0x' })
      return { code: e.code, message: e.message, left, next: chain.raw.at(-1)!.nonce }
    } finally {
      chain.stop()
    }
  }

  test('"not sent" is said of one that did not leave, and only of that', async () => {
    const quiet = console.error
    console.error = () => {}
    try {
      const stops = {
        // The team's Safe is left to one of its people while this one waits.
        GUARDIAN_LAST_METHOD: { during: async (w: ReturnType<typeof world>) => ((w.team!.threshold = 1n), w.teams!.read()) },
        // The relayer cannot even make it, or what records it cannot.
        GUARDIAN_SEND_FAILED: { during: () => Promise.reject(new Error('execution reverted')) },
        'GUARDIAN_SEND_FAILED ': {
          onSend: () => {
            throw new Error('the disk is full')
          },
        },
      }
      for (const [code, o] of Object.entries(stops)) {
        const r = await remove(o)
        expect([code, r.code, r.left, r.next]).toEqual([code, code.trim(), [], 41])
        expect(r.message).toMatch(NOT_SENT)
      }
      // The node had it and did not say so: it may be mined, and is told with its hash.
      const lost = await remove({ takes: false })
      expect([lost.code, lost.left.length, lost.left[0]!.nonce]).toEqual(['GUARDIAN_UNKNOWN', 1, 41])
      expect(lost.message).toContain(lost.left[0]!.hash)
      expect(lost.message).not.toMatch(NOT_SENT)
    } finally {
      console.error = quiet
    }
  })

  test('otto/mamoru#613: what it asks in its turn is over in time, with a provider that never answers, and the transaction of the next account goes out; what it refuses there is not signed', async () => {
    const quiet = console.error
    console.error = () => {}
    const never = () => new Promise<never>(() => {})
    try {
      for (const [name, turn, allowed, want] of [
        ['never', never, true, 'GUARDIAN_READ_UNAVAILABLE'],
        ['refused', async () => {}, false, 'GUARDIAN_NOT_OFFERED'],
        // Sent: the Safe of this test never shows it.
        ['asked', async () => {}, true, 'GUARDIAN_UNKNOWN'],
      ] as const) {
        const chain = rawNode()
        try {
          const w = world({ registry: baseRegistry, owners: [address('SafeWebAuthnSharedSigner', baseRegistry), TEAM], held: { [RECOVERY_MODULE]: { guardians: [FILE], threshold: 1n } } })
          const guardian = new GuardianRelay({ ...(w.guardian as unknown as { deps: GuardianRelayDeps }).deps, send: chain.send, turnMs: 50 })
          const p = await guardian.prepareRemove(account, { guardian: FILE })
          let [turned, reads, signed] = [false, 0, 0]
          chain.node.reading = async () => void reads++
          const gate = () => {
            if (turned && !allowed) throw new BackupOwnerRefusal(409, want, 'not now')
          }
          const one = guardian.submit(account, 'remove', approve(live, p), () => void signed++, gate, { turn: () => ((turned = true), turn()) }).then(() => 'ok', (e: { code: string }) => e.code)
          // Another account's, asked for meanwhile.
          const next = Bun.sleep(5).then(() => chain.send({ to: TEAM, data: '0x' })).then(() => 'out')
          const late = Bun.sleep(3_000).then(() => 'still waiting')
          expect([name, await Promise.race([next, late]), await Promise.race([one, late])]).toEqual([name, 'out', want])
          // Of the one that was refused nothing was read to send it, nothing was signed, and its nonce is the next one's.
          const mine = name === 'asked' ? 1 : 0
          expect([name, reads, signed, chain.raw.map((r) => r.nonce)]).toEqual([name, 1 + mine, mine, mine ? [41, 42] : [41]])
        } finally {
          chain.stop()
        }
      }
    } finally {
      console.error = quiet
    }
  })
})
