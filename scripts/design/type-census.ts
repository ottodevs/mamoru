#!/usr/bin/env bun
// otto/mamoru#544: every text size declared in the app (apps/mamoru-app/src/web) and, when given, in the landing checkout.
// Read-only. Usage: bun scripts/design/type-census.ts [--landing <path to mamoru-landing>] [--json]
// Sizes are normalised to px at 1rem = 16px. `em` and `clamp()/calc()/var()` values are listed apart (they have no fixed size).
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

type Hit = { px: number | null; raw: string; file: string; line: number; kind: 'css' | 'tailwind-arbitrary' | 'tailwind-named' | 'inline' | 'svg-attr'; phone: boolean }

const TW: Record<string, number> = { xs: 12, sm: 14, base: 16, lg: 18, xl: 20, '2xl': 24, '3xl': 30, '4xl': 36, '5xl': 48, '6xl': 60 }

function walk(dir: string, exts: string[], out: string[] = []): string[] {
  for (const n of readdirSync(dir)) {
    if (n === 'node_modules' || n === 'dist' || n.startsWith('.') || n === 'fonts' || n.startsWith('kitchen') || n.endsWith('-dev.tsx')) continue // the kitchen sink and the dev benches are not product UI
    const p = join(dir, n)
    const s = statSync(p)
    if (s.isDirectory()) walk(p, exts, out)
    else if (exts.some((e) => n.endsWith(e)) && !/\.(test|tmp)\./.test(n)) out.push(p)
  }
  return out
}

const toPx = (num: string, unit: string): number | null => {
  const v = Number(num)
  if (unit === 'px') return v
  if (unit === 'rem') return v * 16
  return null // em, %
}

function scan(root: string, exts: string[], keep: (rel: string) => boolean = () => true): Hit[] {
  const hits: Hit[] = []
  for (const file of walk(root, exts).filter((f) => keep(relative(root, f)))) {
    const text = readFileSync(file, 'utf8')
    const lines = text.split('\n')
    // Crude max-width media tracking by brace depth: enough to tell "this size only applies on a phone".
    let depth = 0
    const mobileAt: number[] = []
    lines.forEach((ln, i) => {
      const rel = relative(root, file)
      if (/@media[^{]*max-width/.test(ln)) mobileAt.push(depth)
      const phone = mobileAt.length > 0
      for (const m of ln.matchAll(/font-size:\s*([^;}"'`]+)/g)) {
        const v = (m[1] ?? '').trim().replace(/\s*!important$/, '')
        const sim = v.match(/^([\d.]+)(rem|px|em|%)$/)
        hits.push({ px: sim ? toPx(sim[1]!, sim[2]!) : null, raw: v, file: rel, line: i + 1, kind: file.endsWith('.css') || file.endsWith('.astro') ? 'css' : 'inline', phone })
      }
      for (const m of ln.matchAll(/\btext-\[([\d.]+)(rem|px|em)\]/g)) hits.push({ px: toPx(m[1]!, m[2]!), raw: `${m[1]}${m[2]}`, file: rel, line: i + 1, kind: 'tailwind-arbitrary', phone: false })
      for (const m of ln.matchAll(/(?<![\w-])text-(xs|sm|base|lg|xl|2xl|3xl|4xl|5xl|6xl)(?![\w-])/g)) hits.push({ px: TW[m[1]!] ?? null, raw: `text-${m[1]}`, file: rel, line: i + 1, kind: 'tailwind-named', phone: false })
      for (const m of ln.matchAll(/\bfontSize[:=]\s*\{?\s*['"]?([\d.]+)(px|rem)?['"]?/g)) hits.push({ px: toPx(m[1]!, m[2] ?? 'px'), raw: `${m[1]}${m[2] ?? ''}`, file: rel, line: i + 1, kind: 'svg-attr', phone: false })
      for (const m of ln.matchAll(/\bfont-size="([\d.]+)(px|rem)?"/g)) hits.push({ px: toPx(m[1]!, m[2] ?? 'px'), raw: `${m[1]}${m[2] ?? ''}`, file: rel, line: i + 1, kind: 'svg-attr', phone: false })
      for (const ch of ln) {
        if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          while (mobileAt.length && mobileAt[mobileAt.length - 1]! >= depth) mobileAt.pop()
        }
      }
    })
  }
  return hits
}

type Row = { px: string; count: number; files: Map<string, number>; phone: number }
function table(hits: Hit[]): { fixed: [number, Row][]; other: Map<string, number>; total: number } {
  const fixed = new Map<number, Row>()
  const other = new Map<string, number>()
  for (const h of hits) {
    if (h.px === null) {
      other.set(h.raw, (other.get(h.raw) ?? 0) + 1)
      continue
    }
    const r = fixed.get(h.px) ?? { px: String(h.px), count: 0, files: new Map(), phone: 0 }
    r.count++
    if (h.phone) r.phone++
    r.files.set(h.file, (r.files.get(h.file) ?? 0) + 1)
    fixed.set(h.px, r)
  }
  return { fixed: [...fixed.entries()].sort((a, b) => a[0] - b[0]), other, total: hits.length }
}

// Hex colours written in a stylesheet or a class instead of a token (`var(--color-*)`, `text-ink`).
const TOKENS: Record<string, string> = { '#f4f0e6': 'paper', '#f8f5ef': 'rice', '#0f0f0e': 'ink', '#d9d2c3': 'wash', '#2f5d50': 'emerald', '#8a8578': 'stone', '#5e5a52': 'muted', '#9b2c2c': 'alert', '#6b1f1f': 'alert-ink' }
function colours(root: string, exts: string[]): Map<string, { n: number; files: Set<string> }> {
  const out = new Map<string, { n: number; files: Set<string> }>()
  for (const file of walk(root, exts)) {
    for (const ln of readFileSync(file, 'utf8').split('\n')) {
      if (/^\s*(\/\/|\/\*|\*)/.test(ln)) continue
      for (const m of ln.matchAll(/(?<![A-Za-z0-9&/])#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})(?![A-Za-z0-9])/g)) {
        const raw = m[1]!
        if (raw.length === 3 && !/(color|background|border|fill|stroke|shadow|gradient|bg-|text-)/.test(ln)) continue
        const h = `#${(raw.length === 3 ? [...raw].map((c) => c + c).join('') : raw).toLowerCase()}`
        const r = out.get(h) ?? { n: 0, files: new Set<string>() }
        r.n++
        r.files.add(relative(root, file).split('/').pop()!)
        out.set(h, r)
      }
    }
  }
  return out
}

const args = process.argv.slice(2)
const lp = args.indexOf('--landing')
const json = args.includes('--json')
const here = new URL('../../apps/mamoru-app/src/web', import.meta.url).pathname
const sets: { name: string; hits: Hit[] }[] = [{ name: 'app', hits: scan(here, ['.css', '.tsx']) }]
// pages/app/* is the landing's private UI mockup (old, `/ops/app`), not a public page: counted apart.
if (lp >= 0 && args[lp + 1]) {
  sets.push({ name: 'landing (public pages and components)', hits: scan(join(args[lp + 1]!, 'src'), ['.astro', '.css'], (r) => !r.startsWith('pages/app/')) })
  sets.push({ name: 'landing (private mockup pages/app)', hits: scan(join(args[lp + 1]!, 'src'), ['.astro', '.css'], (r) => r.startsWith('pages/app/')) })
}

if (args.includes('--colors')) {
  const here2 = new URL('../../apps/mamoru-app/src/web', import.meta.url).pathname
  const sets2: { name: string; root: string; exts: string[] }[] = [{ name: 'app', root: here2, exts: ['.css', '.tsx'] }]
  if (lp >= 0 && args[lp + 1]) sets2.push({ name: 'landing', root: join(args[lp + 1]!, 'src'), exts: ['.astro', '.css'] })
  for (const s2 of sets2) {
    const c = colours(s2.root, s2.exts)
    const total = [...c.values()].reduce((a, r) => a + r.n, 0)
    const tok = [...c.entries()].filter(([h]) => TOKENS[h]).reduce((a, [, r]) => a + r.n, 0)
    console.log(`\n## ${s2.name} colours: ${total} hex literals, ${c.size} distinct, ${tok} of them repeat a token\n`)
    console.log('| hex | token | count | files |\n|---|---|---|---|')
    for (const [h, r] of [...c.entries()].sort((a, b) => b[1].n - a[1].n).slice(0, 25)) console.log(`| \`${h}\` | ${TOKENS[h] ?? 'none'} | ${r.n} | ${[...r.files].slice(0, 4).join(', ')} |`)
  }
  process.exit(0)
}
if (json) {
  console.log(JSON.stringify(sets.map((s) => ({ name: s.name, ...Object.fromEntries([['table', table(s.hits).fixed.map(([px, r]) => ({ px, count: r.count }))]]) })), null, 2))
} else {
  for (const s of sets) {
    const t = table(s.hits)
    console.log(`\n## ${s.name}: ${t.total} size declarations, ${t.fixed.length} distinct fixed sizes\n`)
    console.log('| px | rem | count | of which only inside a max-width media query | top files |\n|---|---|---|---|---|')
    for (const [px, r] of t.fixed) {
      const top = [...r.files.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([f, n]) => `${f.split('/').pop()}:${n}`).join(', ')
      console.log(`| ${px}${px < 12 ? ' ⚠' : ''} | ${(px / 16).toFixed(3).replace(/0+$/, '').replace(/\.$/, '')} | ${r.count} | ${r.phone} | ${top} |`)
    }
    console.log('\nNo fixed size (em, %, clamp, calc, var):')
    for (const [k, n] of [...t.other.entries()].sort((a, b) => b[1] - a[1])) console.log(`- \`${k}\` × ${n}`)
  }
}
