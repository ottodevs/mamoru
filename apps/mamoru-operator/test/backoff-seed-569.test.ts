// otto/mamoru#569, spec 016 OBK-P1/R2: the engine's backoff registry survives a restart through accounts.json. Stored as
// strings, read back as the engine's seed; a malformed entry is dropped, never thrown on.
import { describe, expect, test } from 'bun:test'
import { BackoffRegistry, type BackoffEntry } from '@mamoru/scenarios/driver/op-backoff.ts'
import { backoffSeedOf, storedBackoffOf } from '../src/operator.ts'

const entry: BackoffEntry = { key: 'harvest|harvest|pool:A/B/500#7', origin: 'harvest', cls: 'routine', pool: 'pool:A/B/500', tokenId: '7', grant: 'manage-any:pool:A/B/500', count: 3, verdicts: 3, code: 'EHG_SIM_REVERT', detail: 'reverted', since: 1_000n, lastTry: 2_000n, nextAt: 4_400n, fingerprint: '0xab', paged: true }

describe('backoff registry stored and seeded (spec 016 OBK-P1)', () => {
  test('round trip: stored as strings, read back equal; JSON-safe', () => {
    const stored = storedBackoffOf([entry])
    expect(stored[0]).toMatchObject({ since: '1000', lastTry: '2000', nextAt: '4400' })
    const back = backoffSeedOf(JSON.parse(JSON.stringify(stored)))
    expect(back).toEqual([entry])
  })

  test('a malformed or unknown entry is dropped; nothing stored gives no seed', () => {
    const stored = storedBackoffOf([entry])
    expect(backoffSeedOf([{ ...stored[0]!, origin: 'teleport' }, { ...stored[0]!, since: 'yesterday' }, null as never, stored[0]!])).toEqual([entry])
    expect(backoffSeedOf(undefined)).toEqual([])
  })

  test('OBK-R2: a seeded registry keeps the episode and its page, and every key is due at once', () => {
    const r = new BackoffRegistry(backoffSeedOf(storedBackoffOf([entry])), 0n)
    expect(r.blocked(3_000n).size).toBe(0)
    expect(r.get(entry.key)).toMatchObject({ count: 3, paged: true, since: 1_000n })
  })
})
