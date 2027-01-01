// Shared "is it safe to ship" gate. Split so deploy scripts can build with a different env
// (VITE_BETA=1) than the plain `release:check` gate, without building twice.
import { $ } from 'bun'
import { builtRefused, teamOf } from './team-safe.ts'

export async function runTypecheckAndTest(root: string): Promise<void> {
  console.log('-> typecheck')
  await $`bun run typecheck`.cwd(root)

  console.log('-> test (packages apps)')
  await $`bun test packages apps`.cwd(root)

  console.log('-> test (scripts/release)')
  await $`bun test scripts/release scripts/lab`.cwd(root)
}

export async function buildApp(appDir: string, extraEnv: Record<string, string> = {}): Promise<void> {
  console.log('-> build apps/mamoru-app')
  // VITE_BETA is set only by the beta deploy: a stray one in the shell never reaches a production build.
  await $`bun run build`.cwd(appDir).env({ ...process.env, VITE_BETA: '', ...extraEnv })
  const scripts: { f: string; text: string }[] = []
  for await (const f of new Bun.Glob('**/*.js').scan({ cwd: `${appDir}/dist` })) scripts.push({ f, text: await Bun.file(`${appDir}/dist/${f}`).text() })
  // otto/mamoru#615: what was compared before the build is the shell's; this is what the browser gets.
  const team = builtRefused(scripts.map((s) => s.text), teamOf(process.env))
  if (team) throw new Error(team)
  // otto/mamoru#544: the component catalogue is beta only. Any build without VITE_BETA=1 must hold none of its code.
  if (extraEnv.VITE_BETA !== '1') {
    for (const { f, text } of scripts) {
      if (text.includes('Kitchen sink')) throw new Error(`the production build ships the component catalogue (${f}): /kitchen is beta only (otto/mamoru#544)`)
    }
  }
}

/** typecheck + tests + production build. Every deploy script runs this (or its pieces) first. */
export async function runCheck(root: string): Promise<void> {
  await runTypecheckAndTest(root)
  await buildApp(`${root}/apps/mamoru-app`)
  console.log('release:check passed')
}
