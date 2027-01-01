import { expect, test } from 'bun:test'
import { basename } from 'node:path'
import { FILES } from '../../scripts/ink-fields.ts'
import { LAYOUT } from '../../src/web/lib/sumi-fields.ts'
import * as js from '../../src/web/lib/sumi-fields-js.ts'
import { compute, type Compute } from '../../src/web/lib/sumi-plain-draw.ts'

// otto/mamoru#656: the ink's formulas compiled for a browser with no WebGL. CI runs no browser, so this is what keeps them right:
// they are the ones of the shaders as they are now, and what they work out is checked against answers known without them. (One
// backend against the other is not enough: both once had the same mistake.)

for (const [file, make] of Object.entries(FILES))
  test(`${basename(file)} is what the shaders give now (bun scripts/ink-fields.ts writes it)`, async () => {
    expect((await Bun.file(file).text()) === make()).toBe(true)
  })

const [W, H] = [16, 8]
const STRIDE = W + 8
const SIZE = STRIDE * (H + 2) * 2
/** Both numbers of a grid's cells, its border included, from where the cell is. */
const grid = (m: Float32Array, at: number, f: (x: number, y: number) => [number, number]) => {
  for (let y = -1; y <= H; y++) for (let x = -4; x < W + 4; x++) f(x, y).forEach((v, k) => (m[at + k * (SIZE / 2) + (y + 1) * STRIDE + x + 4] = v))
}
const cell = (m: Float32Array, at: number, x: number, y: number, k = 0) => m[at + k * (SIZE / 2) + (y + 1) * STRIDE + x + 4]!
const [U, V, Q, OUT] = [0, 64, 64 + SIZE, 64 + 2 * SIZE]

const plain: Compute = { m: new Float32Array(1 << 16), d: new Uint32Array(0), reserve: () => {}, run: () => {} }
plain.d = new Uint32Array(plain.m.buffer)
plain.run = (fn, ...a) => (js as unknown as Record<string, (m: Float32Array, ...a: number[]) => void>)[fn]!(plain.m, ...a)

for (const [name, get] of [['WebAssembly', compute], ['JS', async () => plain]] as const) {
  test(`${name}: the fluid's passes give what they should on grids with a known answer`, async () => {
    const c = await get()
    // (x, y) to (2x + 3y, 5x + 7y), a step of one cell: its spread is (2 + 7), its turn (5 - 3).
    grid(c.m, V, (x, y) => [2 * x + 3 * y, 5 * x + 7 * y])
    c.run('div', OUT, W, H, U, 0, H, V, W, H)
    expect(cell(c.m, OUT, 5, 3)).toBeCloseTo(9, 4)
    c.run('curl', OUT, W, H, U, 0, H, V, W, H)
    expect(cell(c.m, OUT, 5, 3)).toBeCloseTo(2, 4)
    // Only the rows asked for.
    c.m.fill(0, OUT, OUT + SIZE)
    c.run('div', OUT, W, H, U, 2, 3, V, W, H)
    expect([1, 2, 3].map((y) => Math.round(cell(c.m, OUT, 5, y)))).toEqual([0, 9, 0])
  })

  test(`${name}: smoke in a still air stays where it is, and in a wind moves with it`, async () => {
    const c = await get()
    const set = (u: Record<string, number>) => LAYOUT.advDye.split(' ').forEach((k, i) => (c.m[U + i] = u[k] ?? 0))
    grid(c.m, Q, (x) => [x, 10 * x])
    grid(c.m, V, () => [0, 0])
    const u = { S_x: W, S_y: H, dt: 0.5, k_x: 0, k_y: 0, H: 1, e_x: 1 / W, e_y: 1 / H }
    set(u)
    c.run('advDye', OUT, W, H, U, 0, H, V, Q, W, H, W, H)
    expect(cell(c.m, OUT, 8, 4)).toBeCloseTo(8, 3)
    expect(cell(c.m, OUT, 8, 4, 1)).toBeCloseTo(80, 2)
    grid(c.m, V, () => [4, 0])
    c.run('advDye', OUT, W, H, U, 0, H, V, Q, W, H, W, H)
    const moved = cell(c.m, OUT, 8, 4)
    expect(moved).toBeGreaterThan(0)
    expect(moved).toBeLessThan(7.99)
  })

  test(`${name}: colours become a canvas's pixels, and what is over full cover its light`, async () => {
    const c = await get()
    // Half covered red; nothing; full white; light alone.
    const [r, g, b, a] = [[0.5, 0, 1, 0.2], [0, 0, 1, 0.1], [0, 0, 1, 0], [0.5, 0, 1, 0]]
    ;[r, g, b, a].forEach((v, k) => c.m.set(v!, 1024 + k * 4))
    c.run('pack', 2048, 1024, 4, 3072)
    const px = (at: number) => [...new Uint8Array(c.d.buffer, at * 4, 16)]
    expect(px(2048).slice(0, 4)).toEqual([255, 0, 0, 128])
    expect(px(2048)[7]).toBe(0)
    expect(px(2048).slice(8, 12)).toEqual([255, 255, 255, 255])
    expect(px(3072)[3]).toBe(0)
    expect(px(3072).slice(12)).toEqual([255, 128, 0, 51])
  })
}
