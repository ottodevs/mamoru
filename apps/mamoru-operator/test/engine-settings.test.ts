import { describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { settingsResponseSignature, verifyMetricsSignature } from '@mamoru/operator-auth'
import { createHash } from 'node:crypto'
import { bridgeStuckAfterOf, canonicalSettingsJson, DEFAULT_ENGINE_SETTINGS, ENGINE_SETTINGS_TEMPLATES, type EngineSettings } from '@mamoru/policy'
import { checkPayload, describeAccountCaps, ENGINE_SETTINGS_PATH, LOCAL_OVERRIDE_FILE, EngineSettingsSource, resolveFor, type SettingsVersion } from '../src/engine-settings.ts'

const SECRET = 'op-secret'
const NOW = 1_760_616_000_000
const depth = ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!

const hashOf = (s: unknown) => { try { return createHash('sha256').update(canonicalSettingsJson(s as EngineSettings)).digest('hex') } catch { return 'x' } }
const v = (id: number, env: 'prod' | 'beta', settings: unknown = depth, accountKeys: string[] | null = null) =>
  ({ id, env, accountKeys, template: `t${id}`, settings, hash: hashOf(settings), createdAt: '2026-10-16T00:00:00Z' }) as SettingsVersion

/** A fake app Worker: checks the request signature like the real one and signs what it returns. */
function worker(body: () => unknown, opts: { badSig?: boolean; status?: number } = {}) {
  const calls: string[] = []
  const fetch = async (url: string, init?: RequestInit) => {
    calls.push(url)
    const sig = new Headers(init?.headers).get('x-mamoru-sig')
    if (!(await verifyMetricsSignature(SECRET, 'GET', ENGINE_SETTINGS_PATH, sig, NOW))) return new Response('no', { status: 401 })
    if (opts.status) return new Response('x', { status: opts.status })
    const text = JSON.stringify(body())
    const out = await settingsResponseSignature(opts.badSig ? 'other' : SECRET, text, Math.floor(NOW / 60_000))
    return new Response(text, { status: 200, headers: { 'x-mamoru-sig': out } })
  }
  return { fetch, calls }
}

const source = (fetch: ReturnType<typeof worker>['fetch'], stateDir = mkdtempSync(join(tmpdir(), 'settings-')), extra: object = {}) =>
  new EngineSettingsSource({ url: 'https://app.example', secret: SECRET, stateDir, fetch, now: () => NOW, ...extra })

describe('operator engine settings (spec 006)', () => {
  test('a signed, in-bounds pull applies, is saved as last-known-good (0600) and resolves per account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const w = worker(() => ({ versions: [v(1, 'prod'), v(2, 'prod', DEFAULT_ENGINE_SETTINGS, ['canary-acct']), v(3, 'beta', DEFAULT_ENGINE_SETTINGS)], betaAccounts: ['beta-acct'], servedAt: '2026-10-16T12:00:00.000Z' }))
    const s = source(w.fetch, dir)
    expect(await s.pull()).toBe(true)
    expect(s.forAccount('any').settings.capUsdc).toBe(1000)
    expect(s.forAccount('any').versionId).toBe(1)
    expect(s.forAccount('canary-acct').versionId).toBe(2)
    expect(s.forAccount('CANARY-ACCT').versionId).toBe(2)
    expect(s.forAccount('beta-acct').versionId).toBe(3)
    expect(s.status().source).toBe('d1')
    expect(statSync(join(dir, 'engine-settings.json')).mode & 0o777).toBe(0o600)
    // A new process with the endpoint down runs the last-known-good.
    const again = source(worker(() => ({}), { status: 503 }).fetch, dir)
    expect(again.forAccount('any').versionId).toBe(1)
    expect(again.status().source).toBe('last-known-good')
    await again.pull()
    expect(again.forAccount('any').versionId).toBe(1)
    expect(again.status().lastError).toContain('503')
  })

  test('a response signed with another secret is refused and nothing changes', async () => {
    const s = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }), { badSig: true }).fetch)
    expect(await s.pull()).toBe(false)
    expect(s.forAccount('any').settings).toEqual(DEFAULT_ENGINE_SETTINGS)
    expect(s.status().lastError).toContain('signature')
  })

  test('one version out of the code bounds refuses the whole pull', () => {
    expect(() => checkPayload({ versions: [v(1, 'prod'), v(2, 'beta', { ...depth, capUsdc: 5_000_000 })], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null)).toThrow('capUsdc')
    expect(() => checkPayload({ versions: [v(1, 'prod', { ...depth, depth: null })], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null)).toThrow('needs depth sizing')
  })

  test('a stale or replayed body cannot take an environment back to an older version', async () => {
    let body: unknown = { versions: [v(5, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }
    const s = source(worker(() => body).fetch)
    await s.pull()
    body = { versions: [v(4, 'prod', DEFAULT_ENGINE_SETTINGS)], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }
    expect(await s.pull()).toBe(false)
    expect(s.forAccount('any').versionId).toBe(5)
    expect(s.status().lastError).toContain('stale')
    // A rollback is a new, higher version: accepted.
    body = { versions: [v(6, 'prod', DEFAULT_ENGINE_SETTINGS)], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }
    expect(await s.pull()).toBe(true)
    expect(s.forAccount('any').settings.capUsdc).toBeNull()
  })

  test('the env override wins and is reported; an out-of-bounds combination falls back to defaults plus override', async () => {
    const s = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' })).fetch, undefined, { override: { capUsdc: 50 } })
    await s.pull()
    expect(s.forAccount('any').settings.capUsdc).toBe(50)
    expect(s.forAccount('any').override).toEqual(['capUsdc'])
    expect(s.status().override).toEqual(['capUsdc'])
    const t = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' })).fetch, undefined, { override: { depth: null } })
    await t.pull()
    const r = t.forAccount('any')
    expect(r.source).toBe('default')
    expect(r.settings).toEqual(DEFAULT_ENGINE_SETTINGS)
    expect(r.override).toEqual([])
    expect(t.status().lastError).toContain('out of bounds')
  })

  test('without a URL nothing is pulled and the code defaults run', async () => {
    const w = worker(() => ({}))
    const s = new EngineSettingsSource({ url: null, secret: SECRET, stateDir: mkdtempSync(join(tmpdir(), 'settings-')), fetch: w.fetch })
    expect(await s.pull()).toBe(false)
    expect(w.calls).toEqual([])
    expect(resolveFor(null, 'x').settings).toEqual(DEFAULT_ENGINE_SETTINGS)
    expect(s.forAccount('x').source).toBe('default')
  })

  test('the last-known-good file holds only what passed every check', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const s = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: ['b'], servedAt: '2026-10-16T12:00:00.000Z' })).fetch, dir)
    await s.pull()
    const saved = JSON.parse(readFileSync(join(dir, 'engine-settings.json'), 'utf8'))
    expect(saved.versions.map((x: SettingsVersion) => x.id)).toEqual([1])
    expect(saved.betaAccounts).toEqual(['b'])
  })
})

describe('operator engine settings: integrity and scope (spec 006 review)', () => {
  test('a version whose hash does not match its settings refuses the pull', () => {
    expect(() => checkPayload({ versions: [{ ...v(1, 'prod'), hash: 'deadbeef' }], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null)).toThrow('hash does not match')
  })

  test('a body served before the applied one is a replay, even with the same versions', () => {
    const applied = checkPayload({ versions: [v(1, 'prod')], betaAccounts: ['b'], servedAt: '2026-10-16T12:01:00.000Z' }, null)
    expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, applied)).toThrow('stale')
  })

  test('a body without a valid servedAt is refused', () => {
    expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [] }, null)).toThrow('servedAt')
    expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: 'soon' }, null)).toThrow('servedAt')
  })

  test('one canary per environment: a newer canary retires the older one for every account', () => {
    const p = checkPayload({ versions: [v(1, 'prod', DEFAULT_ENGINE_SETTINGS), v(2, 'prod', depth, ['a', 'b']), v(3, 'prod', depth, ['a'])], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null)
    expect(resolveFor(p, 'a').versionId).toBe(3)
    expect(resolveFor(p, 'b').versionId).toBe(1)
  })

  test('stop() ends the poll: no timer is armed again', async () => {
    const s = new EngineSettingsSource({ url: 'https://app.example', secret: SECRET, stateDir: mkdtempSync(join(tmpdir(), 'settings-')), fetch: (async () => new Response('x', { status: 503 })) as never, now: () => NOW })
    s.start()
    expect((s as unknown as { timer: unknown }).timer).not.toBeNull()
    s.stop()
    expect((s as unknown as { stopped: boolean }).stopped).toBe(true)
  })
})

describe('operator engine settings: Sol review (spec 006)', () => {
  test('a raised cap is refused at pull time when the operator policy is not target-weights', () => {
    expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null, { allocation: 'single-pool' })).toThrow('target-weights')
    expect(checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null, { allocation: 'target-weights' }).versions).toHaveLength(1)
  })

  test('the local emergency file wins over D1 for every account, is re-read on each poll, and a bad one is ignored', async () => {
    const { writeFileSync, rmSync } = await import('node:fs')
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const s = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' })).fetch, dir)
    await s.pull()
    expect(s.forAccount('a').settings.capUsdc).toBe(1000)
    writeFileSync(join(dir, 'engine-settings.local.json'), JSON.stringify(DEFAULT_ENGINE_SETTINGS))
    expect(await s.pull()).toBe(true)
    expect(s.forAccount('a').source).toBe('local')
    expect(s.forAccount('a').settings.capUsdc).toBeNull()
    expect(s.status().source).toBe('local')
    writeFileSync(join(dir, 'engine-settings.local.json'), '{"capUsdc": 5}')
    await s.pull()
    expect(s.forAccount('a').source).toBe('d1')
    expect(s.status().lastError).toContain('ignored')
    rmSync(join(dir, 'engine-settings.local.json'))
    await s.pull()
    expect(s.forAccount('a').versionId).toBe(1)
  })

  test('no successful pull for 15 minutes is reported stale', async () => {
    let t = NOW
    const s = new EngineSettingsSource({ url: 'https://app.example', secret: SECRET, stateDir: mkdtempSync(join(tmpdir(), 'settings-')), fetch: (async () => new Response('x', { status: 503 })) as never, now: () => t })
    await s.pull()
    expect(s.status().stale).toBe(false)
    t = NOW + 16 * 60_000
    await s.pull()
    expect(s.status().stale).toBe(true)
  })
})

describe('operator ops flags (otto/mamoru#129): checkPayload parses `flags`, EngineSettingsSource carries it', () => {
  test('absent flags: every flag reads as off, the pull is not refused', () => {
    const p = checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }, null)
    expect(p.flags).toEqual({ yield_ledger: false, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
  })

  test('explicit null flags: the same as absent', () => {
    const p = checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], flags: null, servedAt: '2026-10-16T12:00:00.000Z' }, null)
    expect(p.flags).toEqual({ yield_ledger: false, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
  })

  test('a non-object flags field refuses the whole pull', () => {
    expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], flags: 'on', servedAt: '2026-10-16T12:00:00.000Z' }, null)).toThrow('flags must be an object')
    expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], flags: ['yield_ledger'], servedAt: '2026-10-16T12:00:00.000Z' }, null)).toThrow('flags must be an object')
  })

  test('a malformed or unknown entry reads as off, the rest of the pull still applies', () => {
    const p = checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], flags: { yield_ledger: 'yes', some_future_flag: true }, servedAt: '2026-10-16T12:00:00.000Z' }, null)
    expect(p.versions).toHaveLength(1)
    expect(p.flags).toEqual({ yield_ledger: false, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
  })

  test('a valid flags object is carried through as-is', () => {
    const p = checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], flags: { yield_ledger: true }, servedAt: '2026-10-16T12:00:00.000Z' }, null)
    expect(p.flags).toEqual({ yield_ledger: true, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
  })

  test('EngineSettingsSource.flags() and status().flags reflect the latest applied pull; no pull yet is every flag off', async () => {
    const s = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], flags: { yield_ledger: true }, servedAt: '2026-10-16T12:00:00.000Z' })).fetch)
    expect(s.flags()).toEqual({ yield_ledger: false, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
    await s.pull()
    expect(s.flags()).toEqual({ yield_ledger: true, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
    expect(s.status().flags).toEqual({ yield_ledger: true, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
  })

  test('a flag flip alone (same versions, same betaAccounts) still reports changed and fires onChange', async () => {
    let onChangeCalls = 0
    let body: unknown = { versions: [v(1, 'prod')], betaAccounts: [], flags: { yield_ledger: false }, servedAt: '2026-10-16T12:00:00.000Z' }
    const s = new EngineSettingsSource({ url: 'https://app.example', secret: SECRET, stateDir: mkdtempSync(join(tmpdir(), 'settings-')), fetch: worker(() => body).fetch, now: () => NOW, onChange: () => onChangeCalls++ })
    expect(await s.pull()).toBe(true)
    expect(onChangeCalls).toBe(1)
    // Same versions and betaAccounts, only the flag moved: still a change.
    body = { versions: [v(1, 'prod')], betaAccounts: [], flags: { yield_ledger: true }, servedAt: '2026-10-16T12:00:00.000Z' }
    expect(await s.pull()).toBe(true)
    expect(onChangeCalls).toBe(2)
    expect(s.flags()).toEqual({ yield_ledger: true, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
    // Truly nothing changed: no second onChange.
    expect(await s.pull()).toBe(false)
    expect(onChangeCalls).toBe(2)
  })

  test('flags survive via last-known-good: a new process with the endpoint down still knows the flag was on', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const w = worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], flags: { yield_ledger: true }, servedAt: '2026-10-16T12:00:00.000Z' }))
    const s = source(w.fetch, dir)
    await s.pull()
    const again = source(worker(() => ({}), { status: 503 }).fetch, dir)
    expect(again.flags()).toEqual({ yield_ledger: true, onchain_action_policy_v4: false, onchain_action_policy_v5: false, monad_sleeves: false, multichain_v6: false, multichain_v6_new: false, one_auth_v4: false, vaults_v7: false, base_v8: false, stables_lp_exit: false, yield_fee: false, second_method_required: false, engine_history_lean: false, deposit_first_empty: false, user_report: false, stopped_in_signature_band: false, kitchen_sink: false, signin_env_hint: false, review_event_driven: false, guardian_recovery: false, settings_menu: false, visitor_example: false })
  })
})

describe('per-account cap overrides (otto/mamoru#26)', () => {
  const at = '2026-10-16T12:00:00.000Z'
  test('absent or null accountCaps is no override; a bad entry refuses the whole pull', () => {
    expect(checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], servedAt: at }, null).accountCaps).toEqual({})
    expect(checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], accountCaps: null, servedAt: at }, null).accountCaps).toEqual({})
    expect(checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], accountCaps: { 'acct-a': 2000 }, servedAt: at }, null).accountCaps).toEqual({ 'acct-a': 2000 })
    for (const bad of [[], 'x', { 'acct-a': 0 }, { 'acct-a': 1_000_001 }, { 'acct-a': '2000' }, { 'acct-a': null }, { 'ACCT-A': 2000 }])
      expect(() => checkPayload({ versions: [v(1, 'prod')], betaAccounts: [], accountCaps: bad, servedAt: at }, null)).toThrow('accountCaps')
  })

  test('precedence: account cap over canary over environment over default; only the named account', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const w = worker(() => ({ versions: [v(1, 'prod'), v(2, 'prod', { ...depth, capUsdc: 1500 }, ['canary-acct', 'big-canary'])], betaAccounts: [], accountCaps: { 'big-acct': 2000, 'big-canary': 5000 }, servedAt: at }))
    const s = source(w.fetch, dir)
    const logs: string[] = []
    const log = console.log
    console.log = (m: string) => void logs.push(m)
    try {
      expect(await s.pull()).toBe(true)
    } finally {
      console.log = log
    }
    expect(logs).toContain('[settings] account caps: big-acct=2000, big-cana=5000')
    expect(s.forAccount('BIG-ACCT').accountCapUsdc).toBe(2000)
    expect(s.forAccount('big-acct').settings.capUsdc).toBe(1000) // the settings themselves are untouched
    expect(s.forAccount('big-canary').accountCapUsdc).toBe(5000)
    expect(s.forAccount('canary-acct').accountCapUsdc).toBeNull()
    expect(s.forAccount('canary-acct').settings.capUsdc).toBe(1500)
    expect(s.forAccount('any').accountCapUsdc).toBeNull()
    expect(s.forAccount('any').settings.capUsdc).toBe(1000)
    // Last-known-good keeps the caps: a new process with the endpoint down still runs them.
    expect(JSON.parse(readFileSync(join(dir, 'engine-settings.json'), 'utf8')).accountCaps).toEqual({ 'big-acct': 2000, 'big-canary': 5000 })
    const again = source(worker(() => ({}), { status: 503 }).fetch, dir)
    expect(again.forAccount('big-acct').accountCapUsdc).toBe(2000)
  })

  test('a change in caps alone is a change; MAMORU_CAP_USDC and the local file win over an account cap', async () => {
    let caps: Record<string, number> = { 'big-acct': 2000 }
    const s = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], accountCaps: caps, servedAt: at })).fetch)
    expect(await s.pull()).toBe(true)
    expect(await s.pull()).toBe(false)
    caps = {}
    expect(await s.pull()).toBe(true)
    expect(s.forAccount('big-acct').accountCapUsdc).toBeNull()
    const env = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], accountCaps: { 'big-acct': 2000 }, servedAt: at })).fetch, undefined, { override: { capUsdc: 50 } })
    await env.pull()
    expect(env.forAccount('big-acct').accountCapUsdc).toBeNull()
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const local = source(worker(() => ({ versions: [v(1, 'prod')], betaAccounts: [], accountCaps: { 'big-acct': 2000 }, servedAt: at })).fetch, dir)
    await local.pull()
    writeFileSync(join(dir, LOCAL_OVERRIDE_FILE), JSON.stringify(DEFAULT_ENGINE_SETTINGS))
    await local.pull()
    expect(local.forAccount('big-acct').accountCapUsdc).toBeNull()
  })

  test('the log line uses 8-character keys, sorted', () => {
    expect(describeAccountCaps({})).toBe('none')
    expect(describeAccountCaps({ 'zz-123456789': 5, '5a7e002d-0000': 2000 })).toBe('5a7e002d=2000, zz-12345=5')
  })
})

describe('otto/mamoru#212: ownerSafes', () => {
  test('an owner\'s other Safes are carried lowercase; malformed refuses the pull; absent is none', () => {
    const base = { versions: [], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' }
    expect(checkPayload({ ...base, ownerSafes: { 'ACCT-1': ['0x00000000000000000000000000000000000000AB'] } }, null).ownerSafes).toEqual({ 'acct-1': ['0x00000000000000000000000000000000000000ab'] })
    expect(checkPayload(base, null).ownerSafes).toEqual({})
    expect(() => checkPayload({ ...base, ownerSafes: { a: ['nope'] } }, null)).toThrow('bad ownerSafes')
    expect(() => checkPayload({ ...base, ownerSafes: [] }, null)).toThrow('ownerSafes must be an object')
  })
})

describe('operator scopedFlags (otto/mamoru#217)', () => {
  const base = { versions: [v(1, 'prod')], betaAccounts: [], servedAt: '2026-10-27T12:00:00.000Z' }
  test('absent or null (old Worker): no entries', () => {
    expect(checkPayload(base, null).scopedFlags).toEqual({})
    expect(checkPayload({ ...base, scopedFlags: null }, null).scopedFlags).toEqual({})
  })
  test('null is everyone; a list is lowercased; a malformed entry is [] (nobody); unknown names are dropped', () => {
    const p = checkPayload({ ...base, scopedFlags: { multichain_v6: [' K ', '0xAB'], monad_sleeves: 'x', yield_ledger: null, nope: ['a'] } }, null)
    expect(p.scopedFlags).toEqual({ multichain_v6: ['k', '0xab'], monad_sleeves: [], yield_ledger: null })
    expect(checkPayload({ ...base, scopedFlags: { multichain_v6: null } }, null).scopedFlags).toEqual({ multichain_v6: null })
  })
  test('guardian_recovery (otto/mamoru#497) reaches the operator with its scope', () => {
    expect(checkPayload({ ...base, scopedFlags: { guardian_recovery: ['K'] } }, null).scopedFlags).toEqual({ guardian_recovery: ['k'] })
  })
  test('a non-object field refuses the pull', () => {
    expect(() => checkPayload({ ...base, scopedFlags: 'k' }, null)).toThrow('scopedFlags must be an object')
  })
})

// otto/mamoru#245 (gate round 1 of #258): bridge.stuckAfterMin survives the pull, the per-account resolution, the env
// override merge and the last-known-good file; nothing on the way drops the key.
describe('bridge.stuckAfterMin through forAccount', () => {
  test('a D1 version with bridge: wide, canary and last-known-good all resolve it; an account without one gets the defaults', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-'))
    const wide = { ...DEFAULT_ENGINE_SETTINGS, bridge: { stuckAfterMin: { sending: 60, burned: 120 } } }
    const canary = { ...DEFAULT_ENGINE_SETTINGS, bridge: { stuckAfterMin: { sending: 25, burned: 50 } } }
    const w = worker(() => ({ versions: [v(1, 'prod', wide), v(2, 'prod', canary, ['canary-acct']), v(3, 'beta', DEFAULT_ENGINE_SETTINGS)], betaAccounts: ['beta-acct'], servedAt: '2026-10-16T12:00:00.000Z' }))
    const s = source(w.fetch, dir, { override: { depth: null } })
    expect(await s.pull()).toBe(true)
    expect(bridgeStuckAfterOf(s.forAccount('any').settings)).toEqual({ sending: 60, burned: 120 })
    expect(bridgeStuckAfterOf(s.forAccount('canary-acct').settings)).toEqual({ sending: 25, burned: 50 })
    expect(bridgeStuckAfterOf(s.forAccount('beta-acct').settings)).toEqual({ sending: 30, burned: 45 })
    const again = source(worker(() => ({}), { status: 503 }).fetch, dir)
    expect(again.status().source).toBe('last-known-good')
    expect(bridgeStuckAfterOf(again.forAccount('any').settings)).toEqual({ sending: 60, burned: 120 })
  })

  test('a version out of bounds is refused at the pull: the defaults run', async () => {
    const bad = { ...DEFAULT_ENGINE_SETTINGS, bridge: { stuckAfterMin: { sending: 5, burned: 120 } } }
    const s = source(worker(() => ({ versions: [v(1, 'prod', bad)], betaAccounts: [], servedAt: '2026-10-16T12:00:00.000Z' })).fetch)
    expect(await s.pull()).toBe(false)
    expect(bridgeStuckAfterOf(s.forAccount('any').settings)).toEqual({ sending: 30, burned: 45 })
  })
})
