// otto/mamoru#649 (spec 023 SP-02, SP-06): the accounts with an automatic stop, from the rows of D1 to what the operator runs:
// the Worker's own route signs them, the operator's own pull reads them, and `stopRuleFor` answers.
import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canonicalSettingsJson, conservadorLiveV8, ENGINE_SETTINGS_TEMPLATES, type Stop } from '@mamoru/policy'
import { baseRegistry } from '@mamoru/registry'
import { engineSettingsRoutes } from '../../mamoru-app/src/api/engine-settings.ts'
import { memoryD1 } from '../../mamoru-app/test/api/d1.ts'
import { EngineSettingsSource } from '../src/engine-settings.ts'
import { Operator } from '../src/operator.ts'
import type { AccountState } from '../src/state.ts'

const NOW = 1_798_000_000_000
const SECRET = 'op-secret'
const KEY = '5a7e0649-0000-4000-8000-000000000001'
const SAFE = '0x5a7e000000000000000000000000000000000649'
const STOP: Stop = { floorBps: 8500, multiplier: 2, reentry: 'hand' }

test('from a row of D1 to the rule the operator runs: only a change to off turns a stop off, and what did not come is not known', async () => {
  const db = memoryD1()
  const flag = (enabled: 0 | 1, accounts: string | null) => db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, accounts, author, reason, created_at) VALUES ('automatic_stop', ?, ?, 'ot', 'test', '2026-12-30T00:00:00Z')`).run(enabled, accounts)
  const settings = (stop?: Stop) => {
    const s = { ...ENGINE_SETTINGS_TEMPLATES['conservador + depth 30/500/5, cap 1000']!, ...(stop ? { stop } : {}) }
    const text = canonicalSettingsJson(s)
    db.raw.query(`INSERT INTO engine_settings_versions (env, account_keys_json, template, settings_json, settings_hash, author, reason, created_at) VALUES ('prod', NULL, 't', ?, ?, 'ot', 'test', '2026-12-30T00:00:00Z')`).run(text, createHash('sha256').update(text).digest('hex'))
  }
  const app = engineSettingsRoutes(() => new Date(NOW))
  const source = new EngineSettingsSource({ url: 'https://app.example', secret: SECRET, stateDir: mkdtempSync(join(tmpdir(), 'stop-')), now: () => NOW, fetch: async (url: string, init?: RequestInit) => app.request(new URL(url).pathname, init, { DB: db, OPERATOR_SECRET: SECRET } as never) })
  const acc = { accountKey: KEY, ctx: { address: SAFE, accountKey: KEY, chainId: 8453 }, active: true, policyId: conservadorLiveV8.policyId, grants: [], ops: [] } as unknown as AccountState
  const op = new Operator(
    { chainId: 8453, registry: baseRegistry, live: true, rpcUrl: 'http://127.0.0.1:9/', bundlerUrl: 'http://127.0.0.1:9/', policy: conservadorLiveV8, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings: source, opsFlags: () => source.flags(), opsScopedFlags: () => source.scopedFlags(), opsBetaAccounts: () => source.betaAccounts() } as never,
    {} as never, {} as never, { state: { accounts: { [KEY]: acc } }, save: () => {} } as never,
  )
  const o = op as unknown as { stopRuleFor(a: AccountState): { stop: Stop | null; off: string | null; known: boolean }; stopReport(a: AccountState): unknown }
  const now = async () => {
    await source.pull()
    expect(source.status().lastError).toBeNull()
    const { off, known } = o.stopRuleFor(acc)
    return [off, known, op.enginePolicyOf(acc).stop ?? null]
  }
  // As every environment is today: no `stop` in the settings and no row of the flag.
  settings()
  expect(await now()).toEqual(['not-set', true, null])
  expect(o.stopReport(acc)).toEqual({ off: 'not-set' })
  // The setting alone turns nothing on, and the reason is the flag.
  settings(STOP)
  expect(await now()).toEqual(['not-named', false, null])
  expect(o.stopReport(acc)).toEqual({ off: 'not-named' })
  for (const named of [KEY, SAFE]) {
    flag(1, named)
    expect(await now()).toEqual([null, true, STOP])
  }
  // On and nobody named, or not one by one: the list before it.
  for (const none of [null, '', '[oops', '*', 'prod']) {
    flag(1, none)
    expect([none, await now()]).toEqual([none, [null, true, STOP]])
  }
  // Another account named: this one was taken out, by somebody.
  flag(1, '5a7e0649-0000-4000-8000-000000000002')
  expect(await now()).toEqual(['not-named', true, null])
  flag(1, KEY)
  await now()
  flag(0, null)
  expect(await now()).toEqual(['not-named', true, null])
  // A Worker that does not send the list: with a stop on, it is held under its last rule.
  flag(1, KEY)
  await now()
  Object.assign(acc, { stop: { on: new Date(NOW).toISOString(), rule: STOP } })
  db.raw.exec('ALTER TABLE ops_flag_changes DROP COLUMN accounts')
  expect(await now()).toEqual(['not-named', false, STOP])
})
