// otto/mamoru#617 (spec 019 ST-05 to ST-07): the operator keeps what each owner chose and applies it over every setting.
// A choice that was lost would buy volatile tokens for someone who chose none, so most of this is about not losing one.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test, type Mock } from 'bun:test'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { remoteAccountKey, v4RemoteAccountKey } from '@mamoru/account/remote'
import { settingsResponseSignature } from '@mamoru/operator-auth'
import { canonicalSettingsJson, conservadorLiveV8, DEFAULT_ENGINE_SETTINGS, type EngineSettings } from '@mamoru/policy'
import { baseRegistry } from '@mamoru/registry'
import { bootOperator } from '../src/boot.ts'
import { EngineSettingsSource, heldStrategies, LOCAL_OVERRIDE_FILE, type SettingsVersion, type StrategyRow } from '../src/engine-settings.ts'
import { Operator } from '../src/operator.ts'

const SECRET = 'op-secret'
const NOW = 1_766_500_000_000
const OWNER = '5a7e0001-0000-4000-8000-000000000001'
const OTHER = '5a7e0002-0000-4000-8000-000000000002'
const FILE = 'engine-settings.json'
const VOLATILE_ON: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 10_000 } }
const NO_VOLATILE: EngineSettings = { ...DEFAULT_ENGINE_SETTINGS, exposure: { volatileBps: 0 } }

const version = (id: number, settings: EngineSettings = DEFAULT_ENGINE_SETTINGS, accountKeys: string[] | null = null): SettingsVersion =>
  ({ id, env: 'prod', accountKeys, template: `t${id}`, settings, hash: createHash('sha256').update(canonicalSettingsJson(settings)).digest('hex'), createdAt: '2026-12-26T00:00:00Z' })
const row = (id: number, strategy = 'vault', over: Partial<StrategyRow> = {}): StrategyRow => ({ id, env: 'prod', strategy, policyId: null, approvedAt: '2026-12-26T00:00:00Z', ...over })
/** What a served entry can be that is not a choice this operator can read; `idOf`: the id it still shows, 0 for none. */
const BAD_ROWS = [null, { ...row(9), id: '9' }, { ...row(9), id: 0 }, { ...row(9), env: 'dev' }, { ...row(9), strategy: 1 }, { ...row(9), policyId: undefined }, row(9, 'policy'), row(9, 'policy', { policyId: ' ' }), { ...row(9), approvedAt: undefined }]
const idOf = (bad: unknown) => (((bad as { id?: unknown } | null)?.id === 9) ? 9 : 0)
type Body = { versions?: SettingsVersion[]; betaAccounts?: string[]; strategies?: unknown }

/** Every body is served after the one before, over restarts too: an older one is refused, and a refused pull proves nothing. */
let served = 0

/** An operator's settings source over a fake app Worker: `serve` sets what it answers next, `down` makes it fail. */
function world(first: Body | 'down', over: { stateDir?: string; override?: object; accounts?: Record<string, object> } = {}) {
  let body = first
  const stateDir = over.stateDir ?? mkdtempSync(join(tmpdir(), 'strategy-'))
  const fetch = (async () => {
    if (body === 'down') return new Response('x', { status: 500 })
    const text = JSON.stringify({ versions: [], betaAccounts: [], ...body, servedAt: new Date(NOW + ++served).toISOString() })
    return new Response(text, { status: 200, headers: { 'x-mamoru-sig': await settingsResponseSignature(SECRET, text, Math.floor(NOW / 60_000)) } })
  }) as never
  let changes = 0
  let saves = 0
  let broken = false
  const source = new EngineSettingsSource({ url: 'https://app.example', secret: SECRET, stateDir, fetch, now: () => NOW, onChange: () => { changes++ }, ...(over.override ? { override: over.override as never } : {}) })
  const op = new Operator({ chainId: 8453, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: conservadorLiveV8, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1, settings: source, strategies: source } as never, {} as never, {} as never, { state: { accounts: over.accounts ?? {} }, save: () => { if (broken) throw new Error('disk full'); saves++ } } as never)
  return {
    source,
    op,
    saves: () => saves,
    disk: (works: boolean) => { broken = !works },
    stateDir,
    changes: () => changes,
    serve: async (next: Body | 'down') => ((body = next), source.pull()),
    /** The policy the engine of `key` decides with. */
    policy: (key = OWNER, policyId = 'conservador-live-v8') => op.enginePolicyOf({ accountKey: key, policyId, active: true, grants: [] } as never),
    /** A new process on the same state dir. */
    restart: (next: Body | 'down') => world(next, { stateDir }),
  }
}
const chosen = { strategies: { [OWNER]: row(7) } }
/** The policy the account already runs, chosen by its owner. */
const pools = (id: number) => ({ strategies: { [OWNER]: row(id, 'policy', { policyId: 'conservador-live-v8' }) } })

// One process runs every file, so the next ones get their console.log back, also when no test of this one runs.
let logs: Mock<typeof console.log>
beforeAll(() => { logs = spyOn(console, 'log').mockImplementation(() => {}) })
const alerts = () => logs.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith('[alert] strategies'))
afterEach(() => { logs.mockClear() })
afterAll(() => { logs.mockRestore() })

describe('the choice goes on top of every setting (S-02)', () => {
  test('a version for everybody, a canary, the local file and an override that falls back to the defaults', async () => {
    const w = world({ ...chosen, versions: [version(1)] })
    await w.source.pull()
    const first = w.policy()
    expect(first.strategy).toBe('vault')
    // The same object while nothing changes, with the session and buckets `Engine.retune` checks.
    expect(w.policy()).toBe(first)
    expect(w.policy(OTHER).strategy).toBeUndefined()
    expect(first.session).toBe(w.policy(OTHER).session)
    expect(first.buckets).toBe(w.policy(OTHER).buckets)

    await w.serve({ ...chosen, versions: [version(2, VOLATILE_ON)] })
    expect(w.policy().strategy).toBe('vault')
    await w.serve({ ...chosen, versions: [version(2, VOLATILE_ON), version(3, VOLATILE_ON, [OWNER])] })
    expect(w.source.forAccount(OWNER).versionId).toBe(3)
    expect(w.policy().strategy).toBe('vault')
    writeFileSync(join(w.stateDir, LOCAL_OVERRIDE_FILE), JSON.stringify(VOLATILE_ON))
    await w.source.pull()
    expect(w.source.forAccount(OWNER).source).toBe('local')
    expect(w.policy().strategy).toBe('vault')

    const bad = world({ ...chosen, versions: [version(1, { ...DEFAULT_ENGINE_SETTINGS, capUsdc: 1000, depth: { impactBps: 30, shareBps: 500 } })] }, { override: { depth: null } })
    await bad.source.pull()
    expect(bad.source.forAccount(OWNER)).toMatchObject({ source: 'default', versionId: null })
    expect(bad.policy().strategy).toBe('vault')
  })

  test('a brake of the settings still reaches an account that chose', async () => {
    const w = world({ ...chosen, versions: [version(1, NO_VOLATILE)] })
    await w.source.pull()
    expect(w.policy()).toMatchObject({ strategy: 'vault', volatileExposureBps: 0 })
  })
})

describe('a choice is never lost (S-03)', () => {
  test('a Worker without the field, one without the account, one that fails, and an older row change nothing', async () => {
    const w = world(chosen)
    await w.source.pull()
    for (const next of [{}, { strategies: null }, { strategies: {} }, { strategies: { [OTHER]: row(9) } }, 'down', { strategies: { [OWNER]: row(6, 'policy', { policyId: 'conservador-live-v8' }) } }] as const) {
      await w.serve(next)
      expect(w.policy().strategy).toBe('vault')
      // And after a restart that finds that same Worker, before its first pull and after it.
      const again = w.restart(next)
      expect(again.policy().strategy).toBe('vault')
      await again.source.pull()
      if (next !== 'down') expect(again.source.status().lastError).toBeNull()
      expect(again.policy().strategy).toBe('vault')
    }
  })

  test('a restart with the Worker down right after the choice, with no other change in that payload', async () => {
    const w = world({ strategies: {} })
    await w.source.pull()
    const before = w.changes()
    expect(await w.serve(chosen)).toBe(true)
    // The engines are told, so the next review already decides with it.
    expect(w.changes()).toBe(before + 1)
    expect(await w.serve(chosen)).toBe(false)
    expect(w.restart('down').policy().strategy).toBe('vault')
  })

  test('a later choice replaces it, whatever the case of the key', async () => {
    const w = world(chosen)
    await w.source.pull()
    await w.serve({ strategies: { [OWNER.toUpperCase()]: row(8, 'policy', { policyId: 'conservador-live-v8' }) } })
    expect(w.policy().strategy).toBeUndefined()
    expect(w.source.strategyOf(OWNER.toUpperCase())).toMatchObject({ id: 8 })
  })

  test('a list that is not one, and an entry out of shape, drop no choice and hold back no brake', async () => {
    const w = world({ ...chosen, versions: [version(1)] })
    await w.source.pull()
    let id = 1
    for (const bad of [[], 'vault', ...BAD_ROWS.map((r) => ({ [OWNER]: r }))]) {
      await w.serve({ versions: [version(++id, NO_VOLATILE)], strategies: bad })
      expect(w.source.forAccount(OTHER)).toMatchObject({ versionId: id, settings: NO_VOLATILE })
      expect(w.policy().strategy).toBe('vault')
      expect(w.policy(OTHER).strategy).toBeUndefined()
      expect(w.source.status().strategies).toMatchObject({ known: true, choices: 1, problem: expect.any(String) })
    }
    expect(alerts()[0]).toContain('the choices held stay')
  })

  test('an entry out of shape does not keep the choice of another owner from arriving; its own account buys nothing until it can be read', async () => {
    for (const bad of BAD_ROWS) {
      const w = world({ strategies: {} })
      await w.source.pull()
      await w.serve({ strategies: { [OTHER]: bad, [OWNER]: row(7) } })
      expect(w.policy().strategy).toBe('vault')
      expect(w.policy(OTHER).strategy).toBe('unknown')
      const again = w.restart('down')
      expect(again.policy().strategy).toBe('vault')
      expect(again.policy(OTHER).strategy).toBe('unknown')
      if (idOf(bad)) await again.serve({ strategies: { [OTHER]: row(8, 'policy', { policyId: 'conservador-live-v8' }) } })
      expect(again.policy(OTHER).strategy).toBe('unknown')
      // The same row, now in shape.
      await w.serve({ strategies: { [OTHER]: row(idOf(bad) || 1, 'policy', { policyId: 'conservador-live-v8' }), [OWNER]: row(7) } })
      expect(w.policy(OTHER).strategy).toBeUndefined()
      expect(w.source.strategyOf(OTHER)).toMatchObject({ id: idOf(bad) || 1, strategy: 'policy' })
      expect(w.source.status().strategies.problem).toBeNull()
    }
  })

  test('an entry out of shape over a held policy buys nothing, until that entry or a later one can be read', async () => {
    for (const bad of BAD_ROWS) {
      const w = world(pools(7))
      await w.source.pull()
      expect(w.policy().strategy).toBeUndefined()
      // It stays so, and said, with a Worker that no longer brings the account or the list, with an older row, and over a
      // restart. An entry that shows its id also rules out the ones before it.
      const older = idOf(bad) ? [pools(7), pools(8)] : [pools(6)]
      for (const next of [{ strategies: { [OWNER]: bad } }, { strategies: { [OWNER]: null } }, { strategies: {} }, {}, { strategies: [] }, ...older]) {
        await w.serve(next)
        for (const x of [w, w.restart('down')]) {
          expect(x.policy().strategy).toBe('unknown')
          expect(x.source.status().strategies.problem).toContain('cannot read the choice of 5a7e0001')
        }
      }
      const id = idOf(bad) || 7
      const again = w.restart(pools(id))
      expect(again.policy().strategy).toBe('unknown')
      await again.source.pull()
      for (const x of [again, again.restart('down')]) {
        expect(x.policy().strategy).toBeUndefined()
        expect(x.source.strategyOf(OWNER)).toMatchObject({ id, strategy: 'policy', policyId: 'conservador-live-v8' })
        expect(x.source.status().strategies.problem).toBeNull()
      }
    }
  })

  test('an entry out of shape over a held vault leaves it, and only that entry or a later one replaces it', async () => {
    for (const bad of BAD_ROWS.filter(idOf)) {
      const w = world(chosen)
      await w.source.pull()
      await w.serve({ strategies: { [OWNER]: bad } })
      const again = w.restart(pools(8))
      await again.source.pull()
      expect(again.source.status().lastError).toBeNull()
      expect(again.policy().strategy).toBe('vault')
      await again.serve(pools(9))
      expect(again.policy().strategy).toBeUndefined()
      expect(again.source.strategyOf(OWNER)).toMatchObject({ id: 9, strategy: 'policy' })
    }
  })

  test('a `seen` of the Worker is ignored: its row is taken, and the next choice too', async () => {
    const w = world(pools(6))
    await w.source.pull()
    await w.serve({ strategies: { [OWNER]: { ...row(7), seen: 10 } } })
    expect(w.source.strategyOf(OWNER)).toEqual(row(7))
    const again = w.restart(pools(8))
    await again.source.pull()
    expect(again.source.strategyOf(OWNER)).toMatchObject({ id: 8, strategy: 'policy' })
    // Nor on an entry that cannot be read.
    await again.serve({ strategies: { [OWNER]: { seen: 10 } } })
    expect(again.policy().strategy).toBe('unknown')
    await again.serve({ strategies: { [OWNER]: row(9) } })
    expect(again.source.strategyOf(OWNER)).toEqual(row(9))
  })

  test('two entries out of shape are both named', async () => {
    const w = world({ strategies: { [OTHER]: null, [OWNER]: null } })
    await w.source.pull()
    expect(alerts()).toEqual([expect.stringContaining('5a7e0001, 5a7e0002')])
  })

  /** The write goes through a temporary file: a directory in its place refuses it. */
  const refuseWrites = (stateDir: string) => {
    mkdirSync(join(stateDir, `${FILE}.tmp`))
    return () => rmdirSync(join(stateDir, `${FILE}.tmp`))
  }

  test('a choice, or a move between environments, whose write failed is not undone by a restart', async () => {
    for (const [first, next, after] of [[{ strategies: {} }, chosen, 'vault'], [pools(7), { ...pools(7), betaAccounts: [OWNER] }, 'unknown']] as const) {
      const w = world({ ...first, versions: [version(1)] } as Body)
      await w.source.pull()
      refuseWrites(w.stateDir)
      await w.serve({ ...next, versions: [version(2, NO_VOLATILE)] } as Body)
      expect(w.policy().strategy).toBe(after)
      expect(w.source.status().lastError).toContain('not written')
      const again = w.restart('down')
      expect(again.policy().strategy).toBe(after)
      // The brake of that payload is there too.
      expect(again.source.forAccount(OTHER).settings).toEqual(NO_VOLATILE)
    }
  })

  test('with nowhere to write it says so at every pull, a restart buys for nobody, and it is written once it can be', async () => {
    const w = world({ strategies: {} })
    await w.source.pull()
    const allow = refuseWrites(w.stateDir)
    rmSync(join(w.stateDir, FILE))
    mkdirSync(join(w.stateDir, FILE))
    await w.serve(chosen)
    await w.serve(chosen)
    expect(w.policy().strategy).toBe('vault')
    expect(alerts().filter((l) => l.includes('do not restart'))).toHaveLength(2)
    const again = w.restart('down')
    expect([again.policy().strategy, again.policy(OTHER).strategy]).toEqual(['unknown', 'unknown'])
    expect(heldStrategies(w.stateDir)!.strategyOf(OWNER)).toBe('unknown')
    allow()
    rmdirSync(join(w.stateDir, FILE))
    // Also with the Worker down by then.
    await w.serve('down')
    expect(w.restart('down').policy().strategy).toBe('vault')
  })

  test('a failed write of anything else leaves the file as it was', async () => {
    const w = world({ ...chosen, versions: [version(1)] })
    await w.source.pull()
    const before = readFileSync(join(w.stateDir, FILE), 'utf8')
    refuseWrites(w.stateDir)
    await w.serve({ ...chosen, versions: [version(2, NO_VOLATILE)] })
    expect(w.source.status().lastError).toContain('not written')
    expect(readFileSync(join(w.stateDir, FILE), 'utf8')).toBe(before)
  })
})

describe('an account whose choice is not known buys nothing (S-04)', () => {
  test('no file and no Worker, also with the local file; it says so once, and ends with the first list', async () => {
    const w = world('down')
    expect(w.policy().strategy).toBe('unknown')
    await w.source.pull()
    writeFileSync(join(w.stateDir, LOCAL_OVERRIDE_FILE), JSON.stringify(DEFAULT_ENGINE_SETTINGS))
    await w.source.pull()
    expect(w.source.forAccount(OWNER).source).toBe('local')
    expect(w.policy().strategy).toBe('unknown')
    expect(alerts()).toHaveLength(1)
    rmSync(join(w.stateDir, LOCAL_OVERRIDE_FILE))
    // A Worker from before the field does not make it known.
    await w.serve({ versions: [version(1)] })
    expect(w.policy().strategy).toBe('unknown')
    // An empty list does: nobody chose, and that is on disk for the next start.
    await w.serve({ versions: [version(1)], strategies: {} })
    expect(w.policy().strategy).toBeUndefined()
    expect(w.restart('down').policy().strategy).toBeUndefined()
    expect(JSON.parse(readFileSync(join(w.stateDir, FILE), 'utf8')).strategies).toEqual({})
  })

  test('a file from before the field, and one that cannot be read, are not an empty list', () => {
    for (const content of [JSON.stringify({ versions: [version(1)], betaAccounts: [], servedAt: '2026-12-26T00:00:00Z' }), '{']) {
      const stateDir = mkdtempSync(join(tmpdir(), 'strategy-'))
      writeFileSync(join(stateDir, FILE), content)
      expect(world('down', { stateDir }).policy().strategy).toBe('unknown')
      expect(heldStrategies(stateDir)!.strategyOf(OWNER)).toBe('unknown')
      expect(alerts().at(-1)).toContain('no account buys')
    }
  })

  test('a file that does not say who is in beta runs no choice, and without a URL what cannot be read is said', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'strategy-'))
    const file = (over: object) => writeFileSync(join(stateDir, FILE), JSON.stringify({ versions: [], ...over }))
    for (const betaAccounts of [undefined, 'none', [null]]) {
      logs.mockClear()
      file({ ...pools(8), betaAccounts })
      expect(world('down', { stateDir }).policy().strategy).toBe('unknown')
      expect(heldStrategies(stateDir)!.strategyOf(OWNER)).toBe('unknown')
      expect(alerts()).toEqual([expect.stringContaining('no list of beta accounts')])
    }
    logs.mockClear()
    file({ betaAccounts: [], strategies: { ...pools(8).strategies, [OTHER]: null } })
    const held = heldStrategies(stateDir)!
    expect(held.strategyOf(OWNER)).toMatchObject({ id: 8 })
    expect(held.strategyOf(OTHER)).toMatchObject({ strategy: 'unread' })
    expect(alerts()).toEqual([expect.stringContaining('cannot read the choice of 5a7e0002')])
  })

  test('a file whose settings no longer pass keeps the choices, over a Worker that does not bring them too', async () => {
    const w = world({ ...chosen, versions: [version(1)] })
    await w.source.pull()
    const file = join(w.stateDir, FILE)
    const held = JSON.parse(readFileSync(file, 'utf8'))
    writeFileSync(file, JSON.stringify({ ...held, versions: [{ ...held.versions[0], hash: 'of-another-build' }] }))
    expect(heldStrategies(w.stateDir)!.strategyOf(OWNER)).toMatchObject({ id: 7 })
    const again = w.restart({ strategies: {} })
    expect(again.source.status()).toMatchObject({ source: 'default', strategies: { known: true, choices: 1 } })
    expect(again.policy().strategy).toBe('vault')
    await again.source.pull()
    expect(again.source.status().lastError).toBeNull()
    expect(again.policy().strategy).toBe('vault')
  })

  test('a policy the choice cannot run on, and one the account does not run yet', async () => {
    const w = world({ strategies: { [OWNER]: row(7), [OTHER]: row(8, 'policy', { policyId: 'conservador-live-v9' }) } })
    await w.source.pull()
    expect(w.policy(OWNER, 'conservador-live-v2').strategy).toBe('unknown')
    expect(w.policy(OTHER).strategy).toBe('unknown')
  })
})

describe('a choice covers the Safe and the environment it was made for (S-06)', () => {
  test('the Safes on other chains of an account that chose buy nothing; every other account is left alone', async () => {
    const w = world(chosen)
    await w.source.pull()
    for (const key of [remoteAccountKey(OWNER, 143), v4RemoteAccountKey(OWNER, 143)]) expect(w.source.strategyOf(key)).toBe('unknown')
    // ST-04: also when its home chose a policy, since the ones on offer hold nothing on another chain.
    await w.serve({ strategies: { [OWNER]: row(8, 'policy', { policyId: 'conservador-live-v8' }) } })
    expect(w.policy().strategy).toBeUndefined()
    expect(w.source.strategyOf(remoteAccountKey(OWNER, 143))).toBe('unknown')
    expect(w.source.strategyOf(remoteAccountKey(OTHER, 143))).toBeNull()
    expect(w.source.strategyOf(OTHER)).toBeNull()
  })

  test('a choice made in the other environment is neither run nor forgotten', async () => {
    const w = world({ strategies: { [OWNER]: row(7, 'vault', { env: 'beta' }) }, betaAccounts: [OWNER] })
    await w.source.pull()
    expect(w.policy().strategy).toBe('vault')
    await w.serve({ strategies: {} })
    expect(w.policy().strategy).toBe('unknown')
    await w.serve({ strategies: { [OWNER]: row(9) } })
    expect(w.policy().strategy).toBe('vault')
  })
})

describe('what a booted operator runs', () => {
  const secret = randomBytes(32).toString('hex')
  // Answers the chain id only: enough to boot, and no account is running.
  const rpc = () => Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req) {
    const one = (r: { id: number; method: string }) => ({ jsonrpc: '2.0', id: r.id, result: r.method === 'eth_chainId' ? '0x2105' : '0x0' })
    const b = (await req.json()) as { id: number; method: string } | { id: number; method: string }[]
    return Response.json(Array.isArray(b) ? b.map(one) : one(b))
  } })
  const cfgOf = async (stateDir: string, over: { settingsUrl?: string } = {}) => {
    const node = rpc()
    const op = await bootOperator({ rpcUrl: `http://127.0.0.1:${node.port}/`, secret, stateDir, port: 0, ...over })
    op.stop()
    node.stop(true)
    return (op.operator as unknown as { cfg: { settings?: unknown; strategies?: { strategyOf(k: string): unknown } } }).cfg
  }

  test('with the settings URL, the choices of that same source', async () => {
    const cfg = await cfgOf(mkdtempSync(join(tmpdir(), 'strategy-')), { settingsUrl: 'http://127.0.0.1:9/' })
    expect(cfg.settings).toBeDefined()
    expect(cfg.strategies).toBe(cfg.settings as never)
    expect(cfg.strategies!.strategyOf(OWNER)).toBe('unknown')
  })

  test('without it, still what its owners chose; with no settings ever, it takes no choices', async () => {
    const w = world(chosen)
    await w.source.pull()
    const cfg = await cfgOf(w.stateDir)
    expect(cfg.settings).toBeUndefined()
    expect(cfg.strategies!.strategyOf(OWNER)).toMatchObject({ id: 7, strategy: 'vault' })
    expect(cfg.strategies!.strategyOf(OTHER)).toBeNull()
    expect((await cfgOf(mkdtempSync(join(tmpdir(), 'strategy-')))).strategies).toBeUndefined()
  })
})

describe('the report per account (ST-08)', () => {
  const account = (key = OWNER, policyId = 'conservador-live-v8') => ({ accountKey: key, policyId, active: true, grants: [], ops: [] })
  const report = (w: ReturnType<typeof world>) => w.op.authorizationsSnapshot().map((a) => a.strategy)
  const vaultRow = { id: 7, strategy: 'vault', policyId: null }

  test('what was chosen, what runs and whether the last body brought it; nobody else has a choice', async () => {
    const w = world(chosen, { accounts: { [OWNER]: account(), [OTHER]: account(OTHER) } })
    // Before the first pull nothing is known: nobody buys.
    expect(report(w)).toEqual([{ choice: null, runs: 'unknown', finished: false }, { choice: null, runs: 'unknown', finished: false }])
    await w.source.pull()
    const none = { choice: null, runs: 'none' as const, finished: false }
    expect(report(w)).toEqual([{ choice: { ...vaultRow, kept: false }, runs: 'vault', finished: false }, none])
    // The row is kept, and said to be, when a body leaves it out, brings an older one, or cannot be read; then it is served again.
    for (const next of [{}, { strategies: {} }, { strategies: { [OWNER]: row(6) } }, { strategies: { [OWNER]: { ...row(8), env: 'dev' } } }]) {
      await w.serve(next)
      expect(report(w)[0]).toEqual({ choice: { ...vaultRow, kept: true }, runs: 'vault', finished: false })
    }
    await w.serve({ strategies: { [OWNER.toUpperCase()]: row(9) } })
    expect(w.source.heldChoiceOf(OWNER.toUpperCase())).toMatchObject({ id: 9 })
    expect(report(w)[0]).toEqual({ choice: { ...vaultRow, id: 9, kept: false }, runs: 'vault', finished: false })
    // A pull that fails says nothing about the row: `settings.stale` does.
    await w.serve('down')
    expect(report(w)[0]!.choice!.kept).toBe(false)
  })

  test('a choice this operator cannot run shows beside `unknown`; a Safe on another chain has none of its own', async () => {
    const sleeve = remoteAccountKey(OWNER, 143)
    const w = world(chosen, { accounts: { [OWNER]: account(OWNER, 'conservador-live-v2'), [sleeve]: account(sleeve) } })
    await w.source.pull()
    expect(report(w)).toEqual([{ choice: { ...vaultRow, kept: false }, runs: 'unknown', finished: false }, { choice: null, runs: 'unknown', finished: false }])
    await w.serve({ strategies: { [OWNER]: row(8, 'policy', { policyId: 'conservador-live-v9' }) } })
    expect(report(w)[0]).toEqual({ choice: { id: 8, strategy: 'policy', policyId: 'conservador-live-v9', kept: false }, runs: 'unknown', finished: false })
    // It says what the engine runs, for every policy an account can be on.
    for (const id of ['conservador-live-v1', 'conservador-live-v2', 'conservador-live-v8'])
      for (const next of [row(9), row(9, 'policy', { policyId: id }), row(9, 'half'), null]) {
        const x = world({ strategies: next ? { [OWNER]: next } : {} }, { accounts: { [OWNER]: account(OWNER, id) } })
        await x.source.pull()
        expect(report(x)[0]!.runs).toBe(x.policy(OWNER, id).strategy ?? (next ? 'policy' : 'none'))
      }
    const p = world(pools(8), { accounts: { [OWNER]: account() } })
    await p.source.pull()
    expect(report(p)[0]).toMatchObject({ runs: 'policy', finished: false })
  })

  test('from disk every row is kept, with the settings URL or without it; an operator with no choices reports null', async () => {
    const w = world(chosen)
    await w.source.pull()
    const again = world('down', { stateDir: w.stateDir, accounts: { [OWNER]: account() } })
    expect(report(again)[0]).toEqual({ choice: { ...vaultRow, kept: true }, runs: 'vault', finished: false })
    expect(heldStrategies(w.stateDir)!.heldChoiceOf(OWNER)).toEqual({ ...vaultRow, kept: true })
    const bare = new Operator({ chainId: 8453, registry: baseRegistry, live: true, rpcUrl: '', bundlerUrl: '', policy: conservadorLiveV8, reviewMs: 1, waitBlockMs: 1, maxWaitBlocks: 1 } as never, {} as never, {} as never, { state: { accounts: { [OWNER]: account() } }, save: () => {} } as never)
    expect(bare.authorizationsSnapshot()[0]!.strategy).toBeNull()
  })

  test('finished is written once, off a review that sent nothing, and stays until the next choice', async () => {
    const acc = account() as ReturnType<typeof account> & { strategyDone?: number }
    const w = world(chosen, { accounts: { [OWNER]: acc } })
    await w.source.pull()
    const price = (name: string, token0: string, token1: string) => ({ name, token0, token1, sqrtPriceX96: 1n << 96n })
    const holding = (usdc: bigint) => ({
      balances: { USDC: usdc, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [], deposits: [],
      pools: [price('pool:USDC/USDT/100', 'USDC', 'USDT'), price('pool:USDC/cbBTC/500', 'USDC', 'cbBTC'), price('pool:WETH/USDC/3000', 'WETH', 'USDC')],
      vaults: [], ethPrice: { token0: 'WETH', sqrtPriceX96: 1n << 96n }, gas: { maxFeePerGas: 1n, opGasUnits: 1n },
    })
    const review = (kind: string, reason: string, usdc = 0n) => (w.op as unknown as { noteStrategyDone(a: object, d: object, o: object): void }).noteStrategyDone(acc, { kind, reason, observationRef: { block: 5n } }, holding(usdc))
    review('vault_deposit', 'DECIDE_ENTER')
    review('hold', 'DECIDE_SLOT_BUSY')
    review('hold', 'STRATEGY_PREFERENCE', 500_000_000n)
    expect([acc.strategyDone, w.saves()]).toEqual([undefined, 0])
    // Not on disk, not said: the next review writes it.
    w.disk(false)
    expect(() => review('hold', 'STRATEGY_PREFERENCE')).toThrow('disk full')
    expect(report(w)[0]!.finished).toBe(false)
    w.disk(true)
    review('hold', 'STRATEGY_PREFERENCE')
    review('hold', 'STRATEGY_PREFERENCE')
    expect([acc.strategyDone, w.saves(), report(w)[0]!.finished]).toEqual([7, 1, true])
    // A later deposit does not undo it, and neither does a body without the row.
    review('hold', 'STRATEGY_PREFERENCE', 500_000_000n)
    await w.serve({ strategies: {} })
    expect(report(w)[0]).toEqual({ choice: { ...vaultRow, kept: true }, runs: 'vault', finished: true })
    // The next choice starts again. Another strategy never finishes by what a vault account holds.
    await w.serve({ strategies: { [OWNER]: row(8) } })
    expect(report(w)[0]!.finished).toBe(false)
    await w.serve(pools(9))
    review('hold', 'STRATEGY_PREFERENCE')
    expect([acc.strategyDone, report(w)[0]!.finished]).toEqual([7, false])
  })
})

describe('the operations of a move carry the choice (ST-15, S-09)', () => {
  type Row = { opId: string; state: string; choice?: { id: number; strategy: string; done?: true; running?: true } }
  type Choice = { id: number; strategy: 'vault' } | null
  type Inside = { strategyMoveOf(a: object): Choice; syncEngineOps(a: object, r: object): void; noteStrategyDone(a: object, d: object, o: object): void }
  const account = (over: object = {}) => ({ accountKey: OWNER, policyId: 'conservador-live-v8', active: true, grants: [], ops: [] as Row[], strategyDone: undefined as number | undefined, ...over })

  /** An engine driven by hand, as the loop runs it: `begin` starts a review, `send` is the operation it sends, `step` both. */
  function engine(w: ReturnType<typeof world>, acc: ReturnType<typeof account>) {
    const op = w.op as unknown as Inside
    const journal = { ops: [] as { opId: string; state: string }[] }
    const runner = { engine: { journal, carried: () => [], cfg: { policy: w.policy() } }, epoch: 1, run: 1, seen: new Map(), alias: new Map(), choice: null as Choice }
    const begin = () => {
      runner.engine.cfg.policy = w.policy()
      runner.choice = op.strategyMoveOf(acc)
    }
    const send = (kind: string, state = 'confirmed', during = () => {}) => {
      const intent = kind === 'vault_deposit' ? { kind, pool: 'vault:gtUSDCp', vault: 'vault:gtUSDCp', assets: 5n } : { kind, pool: 'pool:USDC/cbBTC/500', tokenId: 1n }
      const o = { opId: `op-${journal.ops.length + 1}`, kind, intent, state: 'prepared', stateCode: 'X', causeCode: 'X', observationBlock: 1n }
      journal.ops.push(o)
      op.syncEngineOps(acc, runner)
      during()
      o.state = state
      op.syncEngineOps(acc, runner)
    }
    return { runner, begin, send, step: (...a: Parameters<typeof send>) => (begin(), send(...a)) }
  }
  const choices = (acc: { ops: Row[] }) => acc.ops.map((o) => o.choice?.id ?? null)
  /** GET /ops, on the account as the store has it. */
  const served = (w: ReturnType<typeof world>, acc: object) => {
    ;(w.op as unknown as { account(): object }).account = () => ({ acc })
    return w.op.ops({ accountKey: OWNER } as never, null).ops.map((o) => (o as Row).choice)
  }

  test('from the choice until the move is finished, and nothing before or after', async () => {
    const acc = account()
    const w = world({}, { accounts: { [OWNER]: acc } })
    await w.source.pull()
    const e = engine(w, acc)
    e.step('reduce')
    await w.serve(chosen)
    e.step('reduce')
    e.step('vault_deposit')
    expect(choices(acc)).toEqual([null, 7, 7])
    acc.strategyDone = 7
    // What a later deposit lends is an entry of its own.
    e.step('vault_deposit')
    expect(choices(acc)).toEqual([null, 7, 7, null])
    // Vault again after something else: a move of its own, whose steps never join the first.
    await w.serve({ strategies: { [OWNER]: row(9) } })
    e.step('vault_deposit')
    expect(choices(acc)).toEqual([null, 7, 7, null, 9])
  })

  test('a choice that arrives during a review is not what that review ran for, and one replaced keeps its steps', async () => {
    const acc = account()
    const w = world({}, { accounts: { [OWNER]: acc } })
    await w.source.pull()
    const e = engine(w, acc)
    e.begin()
    await w.serve(chosen)
    e.send('harvest')
    expect(choices(acc)).toEqual([null])
    e.step('reduce')
    await w.serve({ strategies: { [OWNER]: row(9) } })
    e.step('reduce')
    expect(choices(acc)).toEqual([null, 7, 9])
    // The engine has not taken the new weights (a retune that failed): what it runs is not for the choice.
    const before = engine(world({}), acc)
    before.runner.choice = { id: 9, strategy: 'vault' }
    ;(w.op as unknown as Inside).syncEngineOps(acc, { ...before.runner, run: 2, engine: { ...before.runner.engine, journal: { ops: [{ opId: 'op-1', kind: 'harvest', state: 'prepared', stateCode: 'X', causeCode: 'X', intent: { kind: 'harvest', pool: 'p', tokenId: 1n } }] }, cfg: { policy: conservadorLiveV8 } } })
    expect(choices(acc)).toEqual([null, 7, 9, null])
  })

  test('a row keeps its choice as it moves on, also when the move ends or another choice arrives meanwhile', async () => {
    const acc = account()
    const w = world(chosen, { accounts: { [OWNER]: acc } })
    await w.source.pull()
    engine(w, acc).step('reduce', 'confirmed', () => { acc.strategyDone = 7 })
    expect(acc.ops).toMatchObject([{ state: 'confirmed', choice: { id: 7, strategy: 'vault' } }])
  })

  test('`running` is said while the engine is on it, `done` once it got there, and neither when stopped or replaced before', async () => {
    const acc = account()
    const w = world(chosen, { accounts: { [OWNER]: acc } })
    await w.source.pull()
    const e = engine(w, acc)
    e.step('reduce')
    const own = { id: 7, strategy: 'vault' as const }
    expect(served(w, acc)).toEqual([{ ...own, running: true }])
    expect(acc.ops[0]!.choice).toEqual(own)
    acc.active = false
    expect(served(w, acc)).toEqual([own])
    acc.active = true
    await w.serve({ strategies: { [OWNER]: row(9) } })
    e.step('reduce')
    expect(served(w, acc)).toEqual([own, { ...own, id: 9, running: true }])
    // Finished: written on its own steps, with `strategyDone` or not at all.
    const empty = { balances: { USDC: 0n, USDT: 0n, cbBTC: 0n, WETH: 0n }, positions: [], deposits: [], vaults: [], ethPrice: { token0: 'WETH', sqrtPriceX96: 1n << 96n }, gas: { maxFeePerGas: 1n, opGasUnits: 1n }, pools: ['pool:USDC/USDT/100', 'pool:USDC/cbBTC/500', 'pool:WETH/USDC/3000'].map((name) => ({ name, token0: name.slice(5).split('/')[0], token1: name.split('/')[1], sqrtPriceX96: 1n << 96n })) }
    const hold = () => (w.op as unknown as Inside).noteStrategyDone(acc, { kind: 'hold', reason: 'STRATEGY_PREFERENCE', observationRef: { block: 5n } }, empty)
    w.disk(false)
    expect(hold).toThrow('disk full')
    expect(served(w, acc)).toEqual([own, { ...own, id: 9, running: true }])
    w.disk(true)
    hold()
    const got = { ...own, id: 9, done: true as const }
    expect(served(w, acc)).toEqual([own, got])
    // The next choice, and a stop, leave it done.
    await w.serve({ strategies: { [OWNER]: row(11) } })
    acc.active = false
    expect(served(w, acc)).toEqual([own, got])
  })

  test('a choice with no rule that ends its move, one this operator cannot run, and no choices at all: no step', async () => {
    for (const next of [pools(8), { strategies: { [OWNER]: row(8, 'half') } }, { strategies: { [OWNER]: row(8, 'policy', { policyId: 'conservador-live-v9' }) } }]) {
      const acc = account()
      const w = world(next, { accounts: { [OWNER]: acc } })
      await w.source.pull()
      engine(w, acc).step('reduce')
      expect([choices(acc), served(w, acc)]).toEqual([[null], [undefined]])
    }
    // Vault on a policy with no vault bucket buys nothing; what it sells is not a move to the vault.
    const old = account({ policyId: 'conservador-live-v2' })
    const w = world(chosen, { accounts: { [OWNER]: old } })
    await w.source.pull()
    const e = engine(w, old)
    e.runner.engine.cfg.policy = w.policy(OWNER, 'conservador-live-v2')
    e.runner.choice = (w.op as unknown as Inside).strategyMoveOf(old)
    const o = { opId: 'op-1', kind: 'reduce', state: 'prepared', stateCode: 'X', causeCode: 'X', intent: { kind: 'reduce', pool: 'p', tokenId: 1n } }
    e.runner.engine.journal.ops.push(o)
    ;(w.op as unknown as Inside).syncEngineOps(old, e.runner)
    expect(choices(old)).toEqual([null])
  })
})
