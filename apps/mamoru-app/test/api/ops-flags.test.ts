import { describe, expect, test } from 'bun:test'
import { accountFlagsFor, depositFirstFor, guardianRecoveryOffered, parseScope, readOpsFlagState, readOpsFlags } from '../../src/api/ops-flags.ts'
import { allFlagsOff, KEPT_LIST_FLAGS, NAMED_ACCOUNT_FLAGS } from '@mamoru/policy'
import { memoryD1 } from './d1.ts'

const guardianRecoveryFor = async (db: Parameters<typeof guardianRecoveryOffered>[0], account: Parameters<typeof accountFlagsFor>[2]) => (await guardianRecoveryOffered(db, account.env === 'beta' ? 'beta' : 'prod'))?.(account) ?? false

function insert(db: ReturnType<typeof memoryD1>, flag: string, enabled: 0 | 1, createdAt = '2026-10-18T00:00:00Z') {
  db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at) VALUES (?, ?, ?, ?, ?)`).run(flag, enabled, 'ot', 'test', createdAt)
}

describe('readOpsFlags (otto/mamoru#129, migrations/d1/0012_ops_flags.sql)', () => {
  test('migration not applied (no table): every flag off, not an error', async () => {
    const db = memoryD1()
    db.raw.exec('DROP TABLE ops_flag_changes')
    expect(await readOpsFlags(db)).toEqual(allFlagsOff())
  })

  test('table applied, no row for a flag: off', async () => {
    const db = memoryD1()
    expect(await readOpsFlags(db)).toEqual(allFlagsOff())
  })

  test('the newest row wins, whichever way it flips', async () => {
    const db = memoryD1()
    insert(db, 'yield_ledger', 1, '2026-10-18T00:00:00Z')
    expect((await readOpsFlags(db)).yield_ledger).toBe(true)
    insert(db, 'yield_ledger', 0, '2026-10-18T01:00:00Z')
    expect((await readOpsFlags(db)).yield_ledger).toBe(false)
    insert(db, 'yield_ledger', 1, '2026-10-18T02:00:00Z')
    expect((await readOpsFlags(db)).yield_ledger).toBe(true)
  })

  test('a name this code does not know is ignored, not a crash', async () => {
    const db = memoryD1()
    insert(db, 'some_future_flag', 1)
    expect(await readOpsFlags(db)).toEqual(allFlagsOff())
  })
})

describe('scoped flags (otto/mamoru#217, migrations/d1/0021_ops_flag_accounts.sql)', () => {
  let t = 0
  const row = (db: ReturnType<typeof memoryD1>, flag: string, enabled: 0 | 1, accounts: string | null) =>
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 'ot', 'test', ?, ?)`).run(flag, enabled, `2026-10-27T00:00:${String(t++ % 60).padStart(2, '0')}Z`, accounts)

  test('no scope ever: enabled for everyone, flags true, scopedFlags null (explicit)', async () => {
    const db = memoryD1()
    insert(db, 'multichain_v6', 1)
    const s = await readOpsFlagState(db)
    expect(s.flags.multichain_v6).toBe(true)
    expect(s.scopedFlags).toEqual({ multichain_v6: null })
  })

  test('a list: flags reads FALSE (old operators see off), scopedFlags carries it; comma or JSON, lowercased', async () => {
    const db = memoryD1()
    row(db, 'multichain_v6', 1, ' Acct_X, 0xABC ,')
    let s = await readOpsFlagState(db)
    expect(s.flags.multichain_v6).toBe(false)
    expect(s.scopedFlags).toEqual({ multichain_v6: ['acct_x', '0xabc'] })
    row(db, 'multichain_v6', 1, '["A","0xB"]')
    s = await readOpsFlagState(db)
    expect(s.scopedFlags).toEqual({ multichain_v6: ['a', '0xb'] })
  })

  test('an /ops flip (accounts NULL) inherits the previous scope, off and on again; "*" widens explicitly', async () => {
    const db = memoryD1()
    row(db, 'multichain_v6', 1, 'acct_x')
    row(db, 'multichain_v6', 0, null)
    expect(await readOpsFlagState(db)).toMatchObject({ flags: { multichain_v6: false, vaults_v7: false, stables_lp_exit: false, yield_fee: false }, scopedFlags: {} })
    row(db, 'multichain_v6', 1, null)
    const s = await readOpsFlagState(db)
    expect(s.flags.multichain_v6).toBe(false)
    expect(s.scopedFlags).toEqual({ multichain_v6: ['acct_x'] })
    row(db, 'multichain_v6', 1, '*')
    expect(await readOpsFlagState(db)).toMatchObject({ flags: { multichain_v6: true, vaults_v7: false, stables_lp_exit: false, yield_fee: false }, scopedFlags: { multichain_v6: null } })
    row(db, 'multichain_v6', 1, null)
    expect((await readOpsFlagState(db)).scopedFlags).toEqual({ multichain_v6: null })
  })

  test('malformed or empty scope is an empty list (nobody), never everyone', async () => {
    for (const bad of ['', '  ', '[oops', '{"a":1}', '[1,2]']) expect(parseScope(bad)).toEqual([])
    const db = memoryD1()
    row(db, 'multichain_v6', 1, '[oops')
    expect(await readOpsFlagState(db)).toMatchObject({ flags: { multichain_v6: false, vaults_v7: false, stables_lp_exit: false, yield_fee: false }, scopedFlags: { multichain_v6: [] } })
  })

  test.each(NAMED_ACCOUNT_FLAGS.filter((f) => !KEPT_LIST_FLAGS.includes(f)))('%s covers the accounts its newest change names, and a change that names none is off (otto/mamoru#615)', async (flag) => {
    const db = memoryD1()
    const [mine, safe] = [{ accountKey: 'Acct_X', address: '0xAbC0000000000000000000000000000000000001', env: 'beta' }, '0xabc0000000000000000000000000000000000001']
    const on = async () => (await accountFlagsFor(db, [flag], mine))[flag]
    expect(await on()).toBe(false)
    for (const [accounts, list] of [[null, null], ['acct_x', ['acct_x']], [null, null], ['*', null], [safe, [safe]], ['beta', null], ['prod', null], ['', null], ['[oops', null], ['beta, Acct_X, *', ['acct_x']], ['acct_y', ['acct_y']]] as const) {
      row(db, flag, 1, accounts)
      const s = await readOpsFlagState(db)
      // What the operators are sent says the same: never everyone, and no entry when it is off.
      expect([accounts, s.flags[flag], s.scopedFlags]).toEqual([accounts, false, list ? { [flag]: [...list] } : {}])
      expect([accounts, await on()]).toEqual([accounts, !!list && list[0] !== 'acct_y'])
    }
    row(db, flag, 1, 'acct_x')
    row(db, flag, 0, 'acct_x')
    expect(await on()).toBe(false)
    db.raw.exec('ALTER TABLE ops_flag_changes DROP COLUMN accounts')
    insert(db, flag, 1)
    expect([await on(), (await readOpsFlagState(db)).scopedFlags]).toEqual([false, {}])
  })

  test.each([...KEPT_LIST_FLAGS])('%s: a change that is on and names no account keeps the list before it, only off empties it, and what was not read is not sent (otto/mamoru#649)', async (flag) => {
    const db = memoryD1()
    const [mine, safe] = [{ accountKey: 'Acct_X', address: '0xAbC0000000000000000000000000000000000001', env: 'beta' }, '0xabc0000000000000000000000000000000000001']
    const now = async () => {
      const s = await readOpsFlagState(db)
      expect(s.flags[flag]).toBe(false)
      return [s.scopedFlags, (await accountFlagsFor(db, [flag], mine))[flag]]
    }
    // Nobody ever said anything of it: nothing is sent.
    expect(await now()).toEqual([{}, false])
    row(db, flag, 1, '[oops')
    expect(await now()).toEqual([{ [flag]: [] }, false])
    row(db, flag, 1, 'acct_x')
    for (const none of [null, '', '[oops', '[1]', '{"a":1}', 'beta', 'prod', '*', 'beta, *']) {
      row(db, flag, 1, none)
      expect([none, await now()]).toEqual([none, [{ [flag]: ['acct_x'] }, true]])
    }
    row(db, flag, 1, `beta, ${safe}, *`)
    expect(await now()).toEqual([{ [flag]: [safe] }, true])
    row(db, flag, 1, 'acct_y')
    expect(await now()).toEqual([{ [flag]: ['acct_y'] }, false])
    // Off, whatever it names; and on again without saying who is nobody.
    for (const [enabled, accounts] of [[0, 'acct_y'], [1, null]] as const) {
      row(db, flag, enabled, accounts)
      expect(await now()).toEqual([{ [flag]: [] }, false])
    }
    row(db, flag, 1, 'acct_x')
    db.raw.exec('ALTER TABLE ops_flag_changes DROP COLUMN accounts')
    expect(await now()).toEqual([{}, false])
    db.raw.exec('DROP TABLE ops_flag_changes')
    expect(await now()).toEqual([{}, false])
  })

  test('other flags ignore the column and keep their boolean', async () => {
    const db = memoryD1()
    row(db, 'yield_ledger', 1, 'acct_x')
    const s = await readOpsFlagState(db)
    expect(s.flags.yield_ledger).toBe(true)
    expect(s.scopedFlags).toEqual({})
  })

  test('table without the accounts column (migration not applied): flags as before, no scope, no error', async () => {
    const db = memoryD1()
    db.raw.exec('ALTER TABLE ops_flag_changes DROP COLUMN accounts')
    insert(db, 'multichain_v6', 1)
    insert(db, 'yield_ledger', 1)
    const s = await readOpsFlagState(db)
    expect(s.flags).toMatchObject({ multichain_v6: true, yield_ledger: true })
    expect(s.scopedFlags).toEqual({ multichain_v6: null })
    expect((await readOpsFlags(db)).yield_ledger).toBe(true)
  })

  test('no table at all: everything off', async () => {
    const db = memoryD1()
    db.raw.exec('DROP TABLE ops_flag_changes')
    expect(await readOpsFlagState(db)).toMatchObject({ scopedFlags: {} })
  })
})

describe('deposit_first_empty (otto/mamoru#521)', () => {
  let t = 0
  const row = (db: ReturnType<typeof memoryD1>, enabled: 0 | 1, accounts: string | null) =>
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('deposit_first_empty', ?, 'ot', 'test', ?, ?)`).run(enabled, `2026-12-03T00:00:${String(t++ % 60).padStart(2, '0')}Z`, accounts)
  const acct = { accountKey: 'Acct_A', address: '0xAbC0000000000000000000000000000000000001' }

  test('no row: off', async () => {
    expect(await depositFirstFor(memoryD1(), acct)).toBe(false)
  })

  test('on for everyone, then off again', async () => {
    const db = memoryD1()
    row(db, 1, '*')
    expect(await depositFirstFor(db, acct)).toBe(true)
    row(db, 0, null)
    expect(await depositFirstFor(db, acct)).toBe(false)
  })

  test('scoped: by account key or by Safe address, any case; anyone else stays off', async () => {
    const db = memoryD1()
    row(db, 1, 'acct_a')
    expect(await depositFirstFor(db, acct)).toBe(true)
    expect(await depositFirstFor(db, { accountKey: 'acct_b', address: '0x01' })).toBe(false)
    row(db, 1, '0xabc0000000000000000000000000000000000001')
    expect(await depositFirstFor(db, acct)).toBe(true)
    expect(await depositFirstFor(db, { accountKey: 'acct_a', address: null })).toBe(false)
  })

  test('a broken read answers off, never throws', async () => {
    const db = memoryD1()
    db.raw.exec('DROP TABLE ops_flag_changes')
    db.raw.exec('CREATE TABLE ops_flag_changes (id INTEGER)')
    expect(await depositFirstFor(db, acct)).toBe(false)
  })
})

describe('environment scope of the recovery flags (otto/mamoru#493)', () => {
  const scoped = (db: ReturnType<typeof memoryD1>, flag: string, accounts: string) =>
    db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, 1, 'ot', 'test', '2026-12-07T00:00:00Z', ?)`).run(flag, accounts)
  const beta = { accountKey: '11111111-1111-4111-8111-111111111111', address: '0x1111111111111111111111111111111111111111', env: 'beta' }
  const prod = { accountKey: '22222222-2222-4222-8222-222222222222', address: '0x2222222222222222222222222222222222222222', env: 'prod' }

  test('`beta` in the scope covers every beta account, not a production one', async () => {
    const db = memoryD1()
    for (const f of ['account_security', 'recovery_alert_banner', 'recovery_kit_copy', 'guardian_recovery']) scoped(db, f, 'beta')
    expect(await accountFlagsFor(db, ['account_security', 'recovery_alert_banner', 'recovery_kit_copy'], beta)).toEqual({ account_security: true, recovery_alert_banner: true, recovery_kit_copy: true })
    expect(await accountFlagsFor(db, ['account_security', 'recovery_alert_banner', 'recovery_kit_copy'], prod)).toEqual({ account_security: false, recovery_alert_banner: false, recovery_kit_copy: false })
    // Spec 018 RC-50: refused until the passkey it installs can sign in and approve for that account.
    expect(await guardianRecoveryFor(db, beta)).toBe(false)
    scoped(db, 'approve_any_passkey', `${beta.accountKey},${prod.accountKey}`)
    expect(await guardianRecoveryFor(db, beta)).toBe(false)
    db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('second_passkey_live', 1, 'ot', 'test', 'x', NULL)").run()
    expect(await guardianRecoveryFor(db, beta)).toBe(true)
    expect(await guardianRecoveryFor(db, prod)).toBe(false)
    scoped(db, 'approve_any_passkey', prod.accountKey)
    expect((await accountFlagsFor(db, ['guardian_recovery'], beta)).guardian_recovery).toBe(false)
  })

  test('an account without its environment, `prod`, or a flag that moves funds, never widens by environment', async () => {
    const db = memoryD1()
    scoped(db, 'account_security', 'prod')
    expect((await accountFlagsFor(db, ['account_security'], prod)).account_security).toBe(false)
    scoped(db, 'guardian_recovery', 'beta')
    scoped(db, 'withdraw_tiers', 'beta')
    expect(await guardianRecoveryFor(db, { accountKey: beta.accountKey, address: beta.address })).toBe(false)
    expect((await accountFlagsFor(db, ['withdraw_tiers'], beta)).withdraw_tiers).toBe(false)
  })

  test('listed accounts still count alongside an environment', async () => {
    const db = memoryD1()
    scoped(db, 'account_security', `beta,${prod.accountKey}`)
    expect((await accountFlagsFor(db, ['account_security'], prod)).account_security).toBe(true)
    expect((await accountFlagsFor(db, ['account_security'], { ...prod, accountKey: '33333333-3333-4333-8333-333333333333', address: null })).account_security).toBe(false)
  })
})
