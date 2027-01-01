import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FORMAT } from '../../src/web/lib/ink-format.ts'
import { LAYOUT } from '../../src/web/lib/sumi-fields.ts'

// otto/mamoru#656: a tab opened before a deploy has some of the ink's parts and asks for the rest after it. They must speak the same
// format, which is in their path. This is what they said to each other when the number was last raised.
const KNOWN = { format: 1, shape: '6aa6604945ce9266' }

const app = join(import.meta.dir, '../..')
const PARTS = ['sumi-stage', 'sumi-plain', 'sumi-plain-worker', 'sumi-plain-draw', 'sumi-fields-js']
/** What the parts show to each other, as the compiler sees it: no comments, nothing private, no bodies. */
async function shape(): Promise<string> {
  const out = await mkdtemp(join(tmpdir(), 'ink-'))
  try {
    const options = { noEmit: false, declaration: true, emitDeclarationOnly: true, removeComments: true, outDir: out, rootDir: app }
    await Bun.write(join(out, 'tsconfig.json'), JSON.stringify({ extends: join(app, 'tsconfig.json'), compilerOptions: { ...options, types: [] }, include: [], files: PARTS.map((p) => join(app, `src/web/lib/${p}.ts`)) }))
    // It says that `import.meta.env` has no type here (the types of vite are left out) and writes the declarations all the same.
    await Bun.$`bunx tsc -p ${join(out, 'tsconfig.json')}`.cwd(app).quiet().nothrow()
    const read = async (p: string) => (await Bun.file(join(out, `src/web/lib/${p}.d.ts`)).text()).replace(/^\s*(private |import ).*\n/gm, '')
    // Of what every part has its own copy of, only the types and the size of the seal's face go from one to another.
    const shared = (await read('sumi-ink')).match(/^export (type|interface)[^]*?^(\}.*|.*;)$|^export declare const FACE.*$/gm)!.join('\n')
    const parts = await Promise.all(PARTS.map(read))
    return [shared, ...parts, JSON.stringify(LAYOUT)].join('\n')
  } finally {
    await rm(out, { recursive: true })
  }
}

test('what the ink\'s parts say to each other is what this format says: if this fails, raise FORMAT (ink-format.ts) and put the new pair in KNOWN', async () => {
  const s = await shape()
  // It does hold what goes between them.
  for (const word of ['interface Painter', 'type Scene', 'type Frame', 'type ToWorker', "'here' | 'drawn'", 'class PlainInk', 'plainPainter', 'class SumiStage', 'strokeLit']) expect(s).toContain(word)
  expect({ format: FORMAT, shape: new Bun.CryptoHasher('sha256').update(s).digest('hex').slice(0, 16) }).toEqual(KNOWN)
}, 30_000)
