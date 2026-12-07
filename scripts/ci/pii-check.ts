// Fails when a tracked file contains a real user identifier: account keys (full or 8-hex short form), Safe or wallet
// addresses, user ids, emails or names of real people. The repo is public, so the list itself never lives here: CI
// reads it from the PII_DENYLIST secret (one value per line), kept up to date outside the repo. Findings print only the
// path, the line and the kind, never the value. Without the secret it fails in CI and is skipped locally.
//
// usage: PII_DENYLIST="$(cat <private list>)" bun scripts/ci/pii-check.ts
import { $ } from 'bun'

const raw = process.env.PII_DENYLIST ?? ''
if (!raw.trim()) {
  if (process.env.CI) {
    console.error('pii-check: the PII_DENYLIST secret is missing')
    process.exit(1)
  }
  console.log('pii-check: skipped (no PII_DENYLIST locally)')
  process.exit(0)
}

const kindOf = (v: string) =>
  /^0x[0-9a-f]{40}$/.test(v) ? 'address' : /^[0-9a-f]{8}$/.test(v) ? 'account key (short)' : /^[0-9a-f-]{36}$/.test(v) ? 'id' : v.includes('@') ? 'email' : 'name'
const values = [...new Set(raw.split('\n').map((v) => v.trim().toLowerCase()).filter((v) => v.length >= 4))]
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Whole tokens only: a short key inside a longer hex string (a tx hash) is not a hit.
const rx = new RegExp(`(?<![0-9a-z])(${values.map(esc).join('|')})(?![0-9a-z])`, 'gi')

const files = (await $`git ls-files -z`.text()).split('\0').filter(Boolean)
let hits = 0
for (const path of files) {
  const file = Bun.file(path)
  if (file.size === 0 || file.size > 5_000_000) continue
  const bytes = new Uint8Array(await file.arrayBuffer())
  if (bytes.subarray(0, 8000).includes(0)) continue
  const lines = new TextDecoder().decode(bytes).split('\n')
  lines.forEach((line, i) => {
    for (const m of line.matchAll(rx)) {
      hits++
      console.error(`${path}:${i + 1}: real ${kindOf(m[1]!.toLowerCase())} (use a synthetic value)`)
    }
  })
}
if (hits) {
  console.error(`pii-check: ${hits} real user identifier(s) in tracked files. Replace them with synthetic values; see AGENTS.md "No user data in the repo".`)
  process.exit(1)
}
console.log(`pii-check: clean (${files.length} files, ${values.length} values)`)
