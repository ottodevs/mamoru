// The e2e rule of merge-pr.sh (otto/mamoru#366, e2e postmortem of 4 Nov): a change to operator auth, policy ids,
// finality or a public route runs the e2e smoke set (`bun run e2e:smoke`, plus `--policy` when it touches policy ids or
// the registry; otto/mamoru#477) and pastes its table in the pull request. The auth cutoff (#140),
// the v1 policy removal (#251) and the convert finality (#285/#309) were each reviewed and each broke e2e nobody ran.

/** Files whose every change is one of those: operator routes and auth, the app's signed client, policy ids. */
const FILES: RegExp[] = [
  /^apps\/mamoru-operator\/src\/(server|one-auth|admission|remote-peer)\.ts$/,
  /^apps\/mamoru-app\/src\/api\/accounts\/operator\.ts$/,
  /^packages\/policy\/src\/policies(-[a-z0-9]+)?\.ts$/,
  /^packages\/registry\/[^/]+\.json$/,
]
/** Changed lines anywhere else in shipped code that touch the same things. */
const LINES = /finali[sz]ed|finality|confirmations|blockTag|operatorSignature|x-mamoru-|policy_?id/i
const isTest = (path: string) => /(^|\/)test\/|\.test\.ts$/.test(path)
/** The SPA (apps/mamoru-app/src/web) is not what the operator e2e exercise: its words about finality or a policy id are labels. */
const isSpa = (path: string) => path.startsWith('apps/mamoru-app/src/web/')
const shipped = (path: string) => /^(apps|packages)\//.test(path) && !isTest(path) && !isSpa(path)

/** Why a unified diff (`git diff --src-prefix=a/ --dst-prefix=b/`) needs the e2e table: one reason per file, empty
 * when it does not. Throws on a non-empty diff it cannot read, so an unexpected format refuses instead of passing. */
import { type SetName, scriptsOf } from '../../../apps/mamoru-operator/test/e2e-sets.ts'

export function e2eReasons(diff: string): string[] {
  const reasons = new Map<string, string>()
  let file = ''
  let headers = 0
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line)
    if (header) {
      headers++
      file = header[2]!
      if (!isTest(file) && FILES.some((re) => re.test(file))) reasons.set(file, `${file} (operator auth, routes or policy ids)`)
      continue
    }
    if (!shipped(file) || reasons.has(file) || line.startsWith('+++') || line.startsWith('---')) continue
    const m = /^[+-](.*)$/.exec(line)
    const hit = m ? LINES.exec(m[1]!) : null
    if (hit) reasons.set(file, `${file} (changes a line with \`${hit[0]}\`)`)
  }
  if (headers === 0 && diff.trim() !== '') throw new Error('e2e rule: the diff has no `diff --git a/… b/…` header; refusing rather than reading it as empty')
  return [...reasons.values()]
}

const POLICY_FILES = [/^packages\/policy\/src\/policies(-[a-z0-9]+)?\.ts$/, /^packages\/registry\/[^/]+\.json$/]

/** Which e2e set the diff needs: the policy move too when it touches policy ids or the registry. Call it on a diff that
 * e2eReasons already found reasons in. */
export function requiredSet(diff: string): SetName {
  let file = ''
  for (const line of diff.split('\n')) {
    const header = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line)
    if (header) {
      file = header[2]!
      if (!isTest(file) && POLICY_FILES.some((re) => re.test(file))) return 'smoke+policy'
      continue
    }
    if (!shipped(file) || line.startsWith('+++') || line.startsWith('---')) continue
    const m = /^[+-](.*)$/.exec(line)
    if (m && /policy_?id/i.test(m[1]!)) return 'smoke+policy'
  }
  return 'smoke'
}

export type Table = { set: SetName | 'all'; passed: number; total: number }

/** The summary line the e2e runner prints last, pasted in the pull request body: `smoke 6/6 passed`,
 * `smoke+policy 7/7 passed`, or a full run's `16/16 passed`. A table with failures needs a waiver that says why. */
export function e2eTable(body: string): Table | undefined {
  const m = /^\s*(?:(smoke\+policy|smoke) )?(\d+)\/(\d+) passed\s*$/m.exec(body)
  return m ? { set: (m[1] as SetName | undefined) ?? 'all', passed: Number(m[2]), total: Number(m[3]) } : undefined
}
export const allPassed = (t: { passed: number; total: number } | undefined): boolean => !!t && t.total > 0 && t.passed === t.total

/** The table is all green and its set covers the one the diff needs, with every script of that set in it. A table
 * without a set prefix does not count: `e2e:all <names>` prints one for any subset it was given. */
export function covers(t: Table | undefined, need: SetName): boolean {
  if (!t || !allPassed(t)) return false
  if (t.set === 'all') return false
  if (need === 'smoke+policy' && t.set !== 'smoke+policy') return false
  return t.total === scriptsOf(t.set).length
}

/** MAMORU_E2E_WAIVED="<pr>: <why>" waives the rule for that pull request only, never for every merge in the shell. */
export function waiverFor(pr: string, env: string | undefined): string | undefined {
  const m = /^\s*#?(\d+)\s*:\s*(\S.*)$/.exec(env ?? '')
  return m && m[1] === pr ? m[2]!.trim() : undefined
}
