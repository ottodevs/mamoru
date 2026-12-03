// How much judgment a change needs, by the paths it touches (otto/mamoru#514). The merge queue reads it: T1 merges on
// its own once reviewed; T3 waits for a coordinator.
//
//   T1  prose and operator unit tests: nothing deployed reads them.
//   T3  everything else: funds, signing, auth, onboarding, the operator, the app, packages, contracts, migrations,
//       Worker config, CI, dependencies and the release scripts themselves. A path no rule names is T3.
//
// There is no T2. A "read-only" tier for the app API was tried on #514 and dropped after review: a route file gets the
// Worker's bindings and secrets whatever it imports, ENS and pool answers can become inputs to what a user signs, and
// no import rule written over source text holds (extensionless, `.js`, directory, `require` and computed imports). It
// would also have covered none of the 120 pull requests merged before 3 Dec 2026.
//
// An allowlist, not a denylist: code that reaches funds runs through more packages than any list of exclusions keeps up
// with (decide, rpc, uniswap-v3, domain...). Widening it is a decision recorded on otto/mamoru#83.

export type Tier = 1 | 3

export const T1_PATHS: RegExp[] = [
  // Prose, specs and recorded evidence, minus any file an agent reads as instructions.
  // Markdown only: specs/ also holds scorers and scripts (specs/004-loss-control/results/.../score.ts).
  /^(docs|specs|evidence)\/(?!(.*\/)?(AGENTS|CLAUDE|GEMINI|SKILL)\.md$)(?!(.*\/)?\.)[^]*\.md$/,
  // Operator unit tests: no deployed code imports them, and the e2e harness (e2e-*.ts) is not one of them.
  /^apps\/mamoru-operator\/test\/[^/]+\.test\.ts$/,
]

export function tierOf(file: string): Tier {
  return T1_PATHS.some((re) => re.test(file)) ? 1 : 3
}

/** The tier of a change is the tier of its riskiest file. No files is T3: nothing to classify means nobody looked. */
export function tierOfAll(files: readonly string[]): Tier {
  return files.length > 0 && files.every((f) => tierOf(f) === 1) ? 1 : 3
}
