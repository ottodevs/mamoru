import { describe, expect, test } from 'bun:test'
import { allFlagsOff, ENV_SCOPED_ACCOUNT_FLAGS, NAMED_ACCOUNT_FLAGS, OPS_FLAGS, SCOPABLE_FLAGS, SESSION_FLAG_FIELDS } from './ops-flags.ts'

describe('ops flag definitions are the single source', () => {
  test('every flag makes an explicit scopable decision', () => {
    for (const [name, def] of Object.entries(OPS_FLAGS)) if (typeof (def as { scopable?: unknown }).scopable !== 'boolean') throw new Error(`${name}: set scopable: true | false`)
  })
  test('SCOPABLE_FLAGS is exactly the scopable definitions', () => {
    expect([...SCOPABLE_FLAGS].sort() as string[]).toEqual(Object.keys(OPS_FLAGS).filter((f) => (OPS_FLAGS as Record<string, { scopable: boolean }>)[f]!.scopable).sort())
    for (const f of ['yield_ledger', 'onchain_action_policy_v4', 'onchain_action_policy_v5', 'monad_sleeves']) expect(SCOPABLE_FLAGS).not.toContain(f as never)
    for (const f of ['multichain_v6', 'user_report', 'settings_menu', 'guardian_recovery']) expect(SCOPABLE_FLAGS).toContain(f as never)
  })
  test('a flag that names its accounts one by one has a scope, and no environment opens it', () => {
    expect(NAMED_ACCOUNT_FLAGS).toEqual(['team_safe_trial', 'automatic_stop'])
    for (const f of NAMED_ACCOUNT_FLAGS) expect([SCOPABLE_FLAGS.includes(f), ENV_SCOPED_ACCOUNT_FLAGS.includes(f)]).toEqual([true, false])
  })
  test('session-carried flags are scopable and allFlagsOff covers every flag', () => {
    for (const f of Object.keys(SESSION_FLAG_FIELDS)) expect(SCOPABLE_FLAGS).toContain(f as never)
    expect(Object.keys(allFlagsOff()).sort()).toEqual(Object.keys(OPS_FLAGS).sort())
    expect(Object.values(allFlagsOff()).every((v) => v === false)).toBe(true)
  })
})
