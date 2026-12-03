import { describe, expect, test } from 'bun:test'
import { getAddress, zeroAddress } from 'viem'
import type { Address } from '@mamoru/domain'
import { OWNER_MOVE_DUST, startOwnerMove, stepOwnerMove, type OwnerMove, type OwnerMovePorts, type Registration } from '../src/owner-move.ts'

// otto/mamoru#508: the V4 remote's move to a new owner set, one pass at a time (owner-move.ts), with every port stood in.

const S = getAddress(`0x${'5'.repeat(40)}`) as Address // the passkey signer
const B = getAddress(`0x${'b'.repeat(40)}`) as Address // the backup
const C2 = getAddress(`0x${'c'.repeat(40)}`) as Address // a second backup
const OLD = getAddress(`0x${'0a'.repeat(20)}`) as Address
const SK = getAddress(`0x${'5e'.repeat(20)}`) as Address
const from = { address: OLD, accountKey: 'k@143', sessionKey: SK, capUsd: '170000000' }
const CAP = 170_000_000n
const addrOf = (owners: readonly Address[]) => getAddress(`0x${owners.map((o) => o.slice(2, 4)).join('').padEnd(40, 'f')}`) as Address

function world(o: { value?: bigint | null; inFlight?: bigint; open?: boolean; provisioned?: boolean } = {}) {
  const calls: string[] = []
  const knobs = { value: o.value === undefined ? 0n : o.value, inFlight: o.inFlight ?? 0n, open: o.open ?? false, provisioned: o.provisioned ?? true }
  const ports: OwnerMovePorts = {
    fromValue: async (f) => (calls.push(`read ${f.address}`), knobs.value === null ? null : { value: knobs.value, inFlight: knobs.inFlight }),
    returnOpen: () => knobs.open,
    askReturn: async (f, amount) => void calls.push(`return ${f.address} ${amount}`),
    sessionKey: async () => (calls.push('sessionKey'), SK),
    target: (owners, sk) => (sk === SK ? { address: addrOf(owners), accountKey: `k@143.o${owners.length}` } : null),
    register: async (sk) => (calls.push(`register ${sk}`), true),
    provision: async (to) => (calls.push(`provision ${to.accountKey}`), knobs.provisioned),
    now: () => '2026-12-03T00:00:00.000Z',
  }
  return { ports, calls, knobs }
}
const reg = (remote: Address, ready = false): Registration => ({ remote, ready, sessionKey: SK, capUsd: CAP })

describe('owner move (#508)', () => {
  test('drain, register, provision, ready: one step per pass, done only when Base holds the new remote ready', async () => {
    const owners = [B, S]
    const w = world({ value: 50_000_000n })
    let m: OwnerMove = startOwnerMove(owners, from, 'now')
    expect(m.step).toBe('draining')
    // the old remote holds 50 USDC: asked home, nothing else this pass
    let r = await stepOwnerMove(m, owners, reg(OLD), CAP, w.ports)
    expect([r.done, r.readiness, r.move.step]).toEqual([false, false, 'draining'])
    expect(w.calls).toEqual([`read ${OLD}`, `return ${OLD} 50000000`])
    m = r.move
    // the return is on its way: it waits, nothing read or asked
    w.knobs.open = true
    w.calls.length = 0
    r = await stepOwnerMove(m, owners, reg(OLD), CAP, w.ports)
    expect(w.calls).toEqual([])
    expect(r.move.note).toContain('on its way home')
    // minted, dust left: registered for the new owners (same session key)
    w.knobs.open = false
    w.knobs.value = OWNER_MOVE_DUST
    w.calls.length = 0
    r = await stepOwnerMove(r.move, owners, reg(OLD), CAP, w.ports)
    expect(r.move.step).toBe('registering')
    expect(w.calls).toEqual([`read ${OLD}`, `register ${SK}`])
    // V4 registered the new remote: provisioned on Monad, then its readiness flow
    w.calls.length = 0
    r = await stepOwnerMove(r.move, owners, reg(addrOf(owners)), CAP, w.ports)
    expect([r.move.step, r.move.to, r.readiness, r.done]).toEqual(['provisioning', { address: addrOf(owners), accountKey: 'k@143.o2' }, true, false])
    expect(w.calls).toEqual([`provision k@143.o2`])
    // not running yet: no readiness flow
    w.knobs.provisioned = false
    r = await stepOwnerMove(r.move, owners, reg(addrOf(owners)), CAP, w.ports)
    expect([r.readiness, r.done]).toEqual([false, false])
    // ready on Base for these owners: done, nothing more sent
    w.calls.length = 0
    r = await stepOwnerMove(r.move, owners, reg(addrOf(owners), true), CAP, w.ports)
    expect(r.done).toBe(true)
    expect(w.calls).toEqual([])
  })

  test('waits, never guesses: an unreadable old remote, a bridge to it still in flight', async () => {
    for (const [o, note] of [[{ value: null }, 'could not be read'], [{ value: 0n, inFlight: 1n }, 'still in flight']] as const) {
      const w = world(o)
      const r = await stepOwnerMove(startOwnerMove([B, S], from, 'now'), [B, S], reg(OLD), CAP, w.ports)
      expect(r.move.step).toBe('draining')
      expect(r.move.note).toContain(note)
      expect(w.calls.filter((c) => !c.startsWith('read'))).toEqual([])
    }
  })

  test('no remote before the change: straight to registering, with the session key the Monad operator gives', async () => {
    const w = world()
    const m = startOwnerMove([B, S], undefined, 'now')
    expect(m.step).toBe('registering')
    const r = await stepOwnerMove(m, [B, S], reg(zeroAddress), CAP, w.ports)
    expect(w.calls).toEqual(['sessionKey', `register ${SK}`])
    expect(r.move.step).toBe('registering')
  })

  test('the owners change again under the move: it follows them, back to draining, the new remote it had dropped', async () => {
    const w = world()
    let r = await stepOwnerMove(startOwnerMove([B, S], from, 'now'), [B, S], reg(addrOf([B, S])), CAP, w.ports)
    expect(r.move.to?.address).toBe(addrOf([B, S]))
    w.calls.length = 0
    r = await stepOwnerMove(r.move, [C2, B, S], reg(addrOf([B, S])), CAP, w.ports)
    expect(r.move.owners).toEqual([C2, B, S])
    // drained already (dust): registered again for the three owners; the remote for two is never marked ready
    expect(w.calls).toEqual([`read ${OLD}`, `register ${SK}`])
    expect(r.move.to).toBeUndefined()
    expect(r.done).toBe(false)
  })

  test('resumable: a pass from the persisted move after a crash at each step gives the same next step', async () => {
    const owners = [B, S]
    const passes: [OwnerMove, Registration][] = [
      [startOwnerMove(owners, from, 'now'), reg(OLD)],
      [{ ...startOwnerMove(owners, from, 'now'), step: 'registering' }, reg(OLD)],
      [{ ...startOwnerMove(owners, from, 'now'), step: 'registering' }, reg(addrOf(owners))], // registered, the crash came before it was recorded
      [{ ...startOwnerMove(owners, from, 'now'), step: 'provisioning', to: { address: addrOf(owners), accountKey: 'k@143.o2' } }, reg(addrOf(owners), true)],
    ]
    const want = ['registering', 'registering', 'provisioning', 'done']
    for (const [i, [m, g]] of passes.entries()) {
      const w = world()
      const persisted = JSON.parse(JSON.stringify(m)) as OwnerMove
      const r = await stepOwnerMove(persisted, owners, g, CAP, w.ports)
      expect(r.done ? 'done' : r.move.step).toBe(want[i]!)
      // a registration already on chain is never sent again
      if (i >= 2) expect(w.calls.some((c) => c.startsWith('register'))).toBe(false)
    }
  })
})
