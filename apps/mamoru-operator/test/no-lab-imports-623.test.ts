// otto/mamoru#623: the Lab replays the operator's code; none of its own may reach an operator.
import { expect, test } from 'bun:test'
import { existsSync, realpathSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'

const ROOT = realpathSync(join(import.meta.dir, '../../..'))
const LAB = ['packages/backtest/', 'packages/lab-bench/', 'packages/lab-agent/', 'apps/mamoru-lab-runner/', 'scripts/lab/']

/** Every file of the repo that `start` loads, itself included, with the one that loads it. */
async function reached(start: string[]): Promise<Map<string, string>> {
  const by = new Map(start.map((f) => [f, 'the operator']))
  const scan = new Bun.Transpiler({ loader: 'ts' })
  for (const file of by.keys()) {
    for (const { path } of scan.scanImports((await Bun.file(file).text()).replace(/^#!.*/, ''))) {
      if (path.startsWith('node:') || path.startsWith('bun')) continue
      const to = realpathSync(Bun.resolveSync(path, dirname(file)))
      if (to.startsWith(ROOT) && !to.includes('/node_modules/') && /\.ts$/.test(to) && !by.has(to)) by.set(to, relative(ROOT, file))
    }
  }
  return by
}

test('no source of the operator loads a Lab module, directly or through a package', async () => {
  const src = join(ROOT, 'apps/mamoru-operator/src')
  const files = await reached([...new Bun.Glob('**/*.ts').scanSync({ cwd: src, absolute: true })].filter((f) => !f.endsWith('.test.ts')).map((f) => realpathSync(f)))
  // The walk goes through the packages, and the names it looks for are there.
  expect([...files.keys()].some((f) => f.startsWith(join(ROOT, 'packages/decide/')))).toBe(true)
  for (const dir of LAB) expect(existsSync(join(ROOT, dir))).toBe(true)
  expect([...files].filter(([f]) => LAB.some((dir) => relative(ROOT, f).startsWith(dir))).map(([f, by]) => `${relative(ROOT, f)} from ${by}`)).toEqual([])
})
