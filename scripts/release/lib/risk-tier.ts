// How much judgment a change needs, by the paths it touches (otto/mamoru#514). The merge queue and the release train
// read it: T1 and T2 merge on their own once reviewed, and a release made only of them reaches production by policy;
// T3 waits for a coordinator, and for Otto's GO before production.
//
//   T1  prose and unit tests: nothing deployed reads them.
//   T2  reporting and read-only API of the app: shows numbers, moves nothing, signs nothing, authenticates nobody.
//   T3  everything else: funds, signing, auth, onboarding, the operator, packages, contracts, migrations, Worker
//       config, CI, dependencies and the release scripts themselves. A path no rule names is T3.
//
// Allowlists, not denylists: code that reaches funds runs through more packages than any list of exclusions keeps up
// with (decide, rpc, uniswap-v3, domain...). Widening a list is a decision recorded on otto/mamoru#83.

export type Tier = 1 | 2 | 3

export const T1_PATHS: RegExp[] = [
  // Prose, specs and recorded evidence, minus any file an agent reads as instructions.
  // Markdown only: specs/ also holds scorers and scripts (specs/004-loss-control/results/.../score.ts).
  /^(docs|specs|evidence)\/(?!(.*\/)?(AGENTS|CLAUDE|GEMINI|SKILL)\.md$)(?!(.*\/)?\.)[^]*\.md$/,
  // Operator unit tests: no deployed code imports them, and the e2e harness (e2e-*.ts) is not one of them.
  /^apps\/mamoru-operator\/test\/[^/]+\.test\.ts$/,
]

const API = 'apps\\/mamoru-app\\/src\\/api\\/'
/** Files of the app API that only read and report. Each one is held to forbiddenImports by a test, so a T2 file that
 * starts importing signing, auth, account or ledger-writing code fails CI instead of merging on its own. The ledgers
 * (income, savings, flows, cover) stay T3: they write the money a user is shown. */
export const T2_PATHS: RegExp[] = [
  new RegExp(`^${API}accounts\\/(activity|pool-earnings|sampled|worked)(\\.test)?\\.ts$`),
  new RegExp(`^${API}(earned|provenance)(\\.test)?\\.ts$`),
  new RegExp(`^${API}(stats\\/(privacy|queries)|pools\\/(routes|store)|apy\\/source|ens\\/routes)(\\.test)?\\.ts$`),
]

const API_DIR = 'apps/mamoru-app/src/api/'
/** Packages a T2 file may not import, by name. */
const T2_FORBIDDEN_PACKAGES = /^@mamoru\/(account|operator-auth)(\/|$)/
/** Files of the API a T2 file may not import, by repository path: signing, passkeys, sessions, onboarding, the account
 * store and wiring, the operator link, and the ledger writers. */
const T2_FORBIDDEN_FILES: RegExp[] = [
  /^apps\/mamoru-app\/src\/api\/(auth|onboarding|middleware)\//,
  /^apps\/mamoru-app\/src\/api\/accounts\/(store|operator|routes|backup-owner|chain-funding|other-chains|return-home-reads|stop-reads|dashboard)\.ts$/,
  /^apps\/mamoru-app\/src\/api\/(app|remote|sleeves|engine-settings|ops-flags|operator-[a-z-]+|yield-ledger|income-ledger|savings-ledger|flows-ledger|flow-cover|feedback)\.ts$/,
]

/** posix join of a relative import onto the directory of the file that imports it. */
function resolve(file: string, spec: string): string {
  const parts = file.split('/').slice(0, -1)
  for (const seg of spec.split('/')) {
    if (seg === '..') parts.pop()
    else if (seg !== '.' && seg !== '') parts.push(seg)
  }
  return parts.join('/')
}

/** The imports of a T2 file that are not allowed, as written. A relative import that leaves the API is not allowed. */
export function forbiddenImports(file: string, source: string): string[] {
  return importsOf(source).filter((spec) => {
    if (!spec.startsWith('.')) return T2_FORBIDDEN_PACKAGES.test(spec)
    const path = resolve(file, spec)
    return !path.startsWith(API_DIR) || T2_FORBIDDEN_FILES.some((re) => re.test(path))
  })
}

export function tierOf(file: string): Tier {
  if (T1_PATHS.some((re) => re.test(file))) return 1
  if (T2_PATHS.some((re) => re.test(file))) return 2
  return 3
}

/** The tier of a change is the tier of its riskiest file. No files is T3: nothing to classify means nobody looked. */
export function tierOfAll(files: readonly string[]): Tier {
  if (files.length === 0) return 3
  return files.reduce<Tier>((t, f) => (tierOf(f) > t ? tierOf(f) : t), 1)
}

/** The import specifiers of a TypeScript source: `from '…'`, `import '…'` and `import('…')`. */
export function importsOf(source: string): string[] {
  const out: string[] = []
  for (const m of source.matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)['"]([^'"]+)['"]/g)) out.push(m[1]!)
  return out
}
