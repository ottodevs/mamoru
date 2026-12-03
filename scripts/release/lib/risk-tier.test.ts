import { describe, expect, it } from 'bun:test'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { forbiddenImports, importsOf, tierOf, tierOfAll } from './risk-tier.ts'

describe('tierOf', () => {
  it('T1: prose and operator unit tests', () => {
    for (const f of ['docs/process/releasing.md', 'specs/014/spec.md', 'evidence/2026-11/notes.md', 'apps/mamoru-operator/test/state.test.ts'])
      expect(tierOf(f)).toBe(1)
  })
  it('T2: the read-only API files and their tests', () => {
    for (const f of [
      'apps/mamoru-app/src/api/stats/queries.ts',
      'apps/mamoru-app/src/api/pools/routes.ts',
      'apps/mamoru-app/src/api/accounts/activity.ts',
      'apps/mamoru-app/src/api/accounts/worked.test.ts',
      'apps/mamoru-app/src/api/ens/routes.ts',
      'apps/mamoru-app/src/api/earned.ts',
    ])
      expect(tierOf(f)).toBe(2)
  })
  it('T3: funds, auth, ledgers, UI, config, CI, dependencies, release scripts and anything unnamed', () => {
    for (const f of [
      'apps/mamoru-app/src/api/accounts/operator.ts',
      'apps/mamoru-app/src/api/accounts/dashboard.ts',
      'apps/mamoru-app/src/api/accounts/value-series.ts',
      'apps/mamoru-app/src/api/auth/webauthn.ts',
      'apps/mamoru-app/src/api/onboarding/routes.ts',
      'apps/mamoru-app/src/api/yield-ledger.ts',
      'apps/mamoru-app/src/api/income-ledger.ts',
      'apps/mamoru-app/src/api/stats/routes.ts',
      'apps/mamoru-app/src/api/apy/routes.ts',
      'apps/mamoru-app/src/api/app.ts',
      'apps/mamoru-app/src/web/lib/passkey-sign.ts',
      'apps/mamoru-app/src/web/components/Home.tsx',
      'apps/mamoru-app/wrangler.jsonc',
      'apps/mamoru-operator/src/operator.ts',
      'apps/mamoru-operator/test/e2e-all.ts',
      'packages/domain/src/index.ts',
      'migrations/d1/0042_x.sql',
      'contracts/src/Vault.sol',
      '.github/workflows/ci.yml',
      'package.json',
      'bun.lock',
      'scripts/release/lib/risk-tier.ts',
      'scripts/merge-pr.sh',
      'docs/AGENTS.md',
      'apps/mamoru-app/src/api/stats/queries.ts.bak',
      'apps/mamoru-app/src/api/stats/nested/queries.ts',
    ])
      expect(tierOf(f)).toBe(3)
  })
  it('a change is as risky as its riskiest file; no files is T3', () => {
    expect(tierOfAll(['docs/a.md'])).toBe(1)
    expect(tierOfAll(['docs/a.md', 'apps/mamoru-app/src/api/pools/store.ts'])).toBe(2)
    expect(tierOfAll(['docs/a.md', 'apps/mamoru-app/src/api/auth/routes.ts'])).toBe(3)
    expect(tierOfAll([])).toBe(3)
  })
})

describe('forbiddenImports', () => {
  const f = 'apps/mamoru-app/src/api/accounts/activity.ts'
  it('reads static, side-effect and dynamic imports', () => {
    expect(importsOf(`import a from './a.ts'\nimport './b.ts'\nconst c = await import('./c.ts')\nexport { d } from "./d.ts"`)).toEqual(['./a.ts', './b.ts', './c.ts', './d.ts'])
  })
  it('refuses signing, auth, the account store, ledger writers and paths outside the API, resolved from the file', () => {
    expect(forbiddenImports(f, `import { x } from '@mamoru/account'`)).toEqual(['@mamoru/account'])
    expect(forbiddenImports(f, `import { x } from '@mamoru/operator-auth/sign'`)).toEqual(['@mamoru/operator-auth/sign'])
    expect(forbiddenImports(f, `import { x } from './store.ts'`)).toEqual(['./store.ts'])
    expect(forbiddenImports(f, `import { x } from '../auth/webauthn.ts'`)).toEqual(['../auth/webauthn.ts'])
    expect(forbiddenImports(f, `import { x } from '../yield-ledger.ts'`)).toEqual(['../yield-ledger.ts'])
    expect(forbiddenImports(f, `import { x } from '../../web/lib/passkey.ts'`)).toEqual(['../../web/lib/passkey.ts'])
  })
  it('allows types, reads and other T2 files', () => {
    expect(forbiddenImports(f, `import type { AppEnv } from '../context.ts'\nimport { x } from '../env.ts'\nimport { y } from '@mamoru/domain'\nimport { z } from './worked.ts'\nimport { Hono } from 'hono'`)).toEqual([])
  })
})

// The invariant that lets T2 merge on its own: no T2 file in the tree imports anything that signs, authenticates or
// writes money. A change that breaks it fails CI, so it cannot reach the queue green.
describe('T2 files in the tree', () => {
  const root = join(import.meta.dir, '../../..')
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]))
  const t2 = walk(join(root, 'apps/mamoru-app/src/api')).map((p) => relative(root, p)).filter((p) => tierOf(p) === 2)
  it('exist (the list names real files)', () => expect(t2.length).toBeGreaterThanOrEqual(10))
  for (const file of t2) it(`${file} imports nothing forbidden`, () => expect(forbiddenImports(file, readFileSync(join(root, file), 'utf8'))).toEqual([]))
})
