// Fails when the repo would publish a real user identifier: account keys (full or 8-hex short form), Safe or wallet
// addresses (with or without 0x, full or shortened 0xABCD…WXYZ), user ids, emails or names of real people. The repo is
// public, so the list never lives here: it comes from the PII_DENYLIST secret (one value per line, refreshed outside the
// repo). This script never executes or imports code from the change it checks: it reads git objects as data.
//
// Modes (.github/workflows/pii.yml):
//   PII_HEAD set (pull_request_target): the files a PR adds or changes between PII_BASE and PII_HEAD, path and content.
//   otherwise (push to main/beta, or locally): every tracked file of HEAD.
// Output: path (JSON-escaped), line and kind only, never the value, between ::stop-commands:: markers.
import { $ } from 'bun'

const raw = process.env.PII_DENYLIST ?? ''
if (!raw.trim()) {
  if (process.env.PII_HEAD && (process.env.PII_ACTOR ?? '').endsWith('[bot]')) {
    console.log('pii-check: skipped for a bot actor without the secret')
    process.exit(0)
  }
  if (process.env.CI) {
    console.error('pii-check: the PII_DENYLIST secret is missing')
    process.exit(1)
  }
  console.log('pii-check: skipped (no PII_DENYLIST locally)')
  process.exit(0)
}

// Normalise the list: lowercase; an address also as bare hex and in its shortened prose forms.
const kinds = new Map<string, string>()
for (const line of raw.split('\n')) {
  const v = line.trim().toLowerCase()
  if (!v) continue
  if (/^0x[0-9a-f]{40}$/.test(v)) {
    kinds.set(v, 'address').set(v.slice(2), 'address')
    for (const sep of ['…', '...', '..']) kinds.set(`${v.slice(0, 6)}${sep}${v.slice(-4)}`, 'address (short)')
  } else if (/^[0-9a-f]{8}$/.test(v)) kinds.set(v, 'account key (short)')
  else if (/^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(v)) kinds.set(v, 'id')
  else if (v.includes('@')) kinds.set(v, 'email')
  else kinds.set(v, 'name')
}
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const values = [...kinds.keys()].sort((a, b) => b.length - a.length)
// Whole tokens only: a short key inside a longer hex string (a tx hash) is not a hit.
const rx = new RegExp(`(?<![0-9a-z])(${values.map(esc).join('|')})(?![0-9a-z])`, 'gi')

const decode = (b: Uint8Array): string | null => {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b)
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b)
  if (b.subarray(0, 8000).includes(0)) return null // binary
  return new TextDecoder().decode(b)
}

const head = process.env.PII_HEAD || 'HEAD'
const base = process.env.PII_BASE
const paths = process.env.PII_HEAD
  ? (await $`git diff -z --name-only --no-renames --diff-filter=ACMRT ${base}...${head}`.text()).split('\0').filter(Boolean)
  : (await $`git ls-tree -r -z --name-only ${head}`.text()).split('\0').filter(Boolean)

const found: string[] = []
// A path can itself hold a value: it is printed with every match replaced by its kind.
const safePath = (path: string) => JSON.stringify(path.replace(rx, (m) => `<${kinds.get(m.toLowerCase()) ?? 'identifier'}>`))
const report = (path: string, line: number, value: string) =>
  found.push(`${safePath(path)}:${line}: real ${kinds.get(value.toLowerCase()) ?? 'identifier'} (use a synthetic value)`)
// One `git cat-file --batch` for every blob: object ids from ls-tree, contents streamed back in order.
const ids = new Map<string, string>()
{
  const listing = process.env.PII_HEAD
    ? paths.length ? await $`git ls-tree -z ${head} -- ${paths}`.env({ ...process.env, GIT_LITERAL_PATHSPECS: '1' }).text() : ''
    : await $`git ls-tree -r -z ${head}`.text()
  for (const entry of listing.split('\0').filter(Boolean)) {
    const [meta, path] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)]
    const [, type, id] = meta.split(' ')
    if (type === 'blob' && id) ids.set(path, id)
  }
}
const order = [...ids.entries()]
const proc = order.length
  ? Bun.spawn(['git', 'cat-file', '--batch'], { stdin: new Blob([order.map(([, id]) => id).join('\n') + '\n']), stdout: 'pipe' })
  : null
const all = proc ? new Uint8Array(await new Response(proc.stdout).arrayBuffer()) : new Uint8Array()
if (proc && (await proc.exited) !== 0) {
  console.error('pii-check: git cat-file --batch failed')
  process.exit(1)
}
let at = 0
const contents = new Map<string, Uint8Array>()
for (const [path] of order) {
  const nl = all.indexOf(10, at)
  const size = Number(new TextDecoder().decode(all.subarray(at, nl)).split(' ')[2])
  if (nl < 0 || !Number.isFinite(size)) {
    console.error('pii-check: unreadable git cat-file output')
    process.exit(1)
  }
  contents.set(path, all.subarray(nl + 1, nl + 1 + size))
  at = nl + 1 + size + 1
}
if (at !== all.length) {
  console.error('pii-check: git cat-file output did not match the objects asked for')
  process.exit(1)
}
for (const path of paths) {
  for (const m of path.matchAll(rx)) report(path, 0, m[1]!)
  const bytes = contents.get(path)
  if (!bytes) continue
  const text = decode(bytes)
  if (text === null) continue
  text.split('\n').forEach((line, i) => {
    for (const m of line.matchAll(rx)) report(path, i + 1, m[1]!)
  })
}

const token = crypto.randomUUID()
console.log(`::stop-commands::${token}`)
for (const f of found) console.log(f)
console.log(`::${token}::`)
if (found.length) {
  console.error(`pii-check: ${found.length} real user identifier(s). Replace them with synthetic values; see AGENTS.md "No user data in the repo".`)
  process.exit(1)
}
console.log(`pii-check: clean (${paths.length} files, ${kinds.size} forms)`)
