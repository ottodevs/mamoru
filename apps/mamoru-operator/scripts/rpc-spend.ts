#!/usr/bin/env bun
/**
 * RPC spend of the operators, per hour, from their rpc-usage.json rings: keyed requests (QuickNode, Alchemy), public
 * pools and HyperSync, the keyed methods and the loops (components) that cost the most, and QuickNode credits at a flat
 * 20 per standard method (quicknode.com/api-credits/base). Reads state files only; never a URL or a key.
 *
 *   bun apps/mamoru-operator/scripts/rpc-spend.ts [hours=8] [base|monad|both]
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

type Counters = { requests: number }
type Hour = { hourStart: number; data: Record<string, Record<string, Counters>> }
type Usage = { ring: Hour[]; components?: { ring?: Hour[] }; budget?: Record<string, { start: number; units: number }> }

const KEYED = new Set(['quiknode.pro', 'alchemy.com'])
const QN_CREDITS_PER_REQUEST = 20
const STATE: Record<string, string> = { base: 'mamoru-operator', monad: 'mamoru-operator-monad' }

const hours = Number(process.argv[2] ?? 8)
const which = process.argv[3] ?? 'both'
const sum = (m: Record<string, Counters> | undefined) => Object.values(m ?? {}).reduce((s, c) => s + c.requests, 0)
const hourLabel = (ms: number) => new Date(ms).toISOString().slice(8, 13).replace('T', ' ') + 'Z'
const top = (m: Record<string, number>, n: number) =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, v]) => `${k.replace(/^eth_/, '')}=${v}`)
    .join(' ')

for (const [name, dir] of Object.entries(STATE)) {
  if (which !== 'both' && which !== name) continue
  const path = join(homedir(), '.local/state', dir, 'rpc-usage.json')
  let u: Usage
  try {
    u = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    console.log(`== ${name}: no ${path}`)
    continue
  }
  const comps = new Map((u.components?.ring ?? []).map((h) => [h.hourStart, h.data]))
  console.log(`== ${name}`)
  console.log('hour     keyed     QN   ALC    pub hsync  QNcred  top keyed methods | top loops')
  for (const h of u.ring.slice(-hours)) {
    const qn = sum(h.data['quiknode.pro'])
    const al = sum(h.data['alchemy.com'])
    const hs = sum(h.data.hypersync)
    const pub = Object.entries(h.data).filter(([p]) => !KEYED.has(p) && p !== 'hypersync').reduce((s, [, m]) => s + sum(m), 0)
    const methods: Record<string, number> = {}
    for (const p of KEYED) for (const [m, c] of Object.entries(h.data[p] ?? {})) methods[m] = (methods[m] ?? 0) + c.requests
    const loops: Record<string, number> = {}
    for (const [k, m] of Object.entries(comps.get(h.hourStart) ?? {})) loops[k] = sum(m)
    const cols = [qn + al, qn, al, pub, hs, qn * QN_CREDITS_PER_REQUEST].map((n, i) => String(n).padStart([6, 6, 5, 6, 5, 7][i]!))
    console.log(`${hourLabel(h.hourStart)} ${cols.join(' ')}  ${top(methods, 4)} | ${top(loops, 5)}`)
  }
  const qnBudget = u.budget?.['quiknode.pro']
  if (qnBudget) console.log(`QuickNode units since ${hourLabel(qnBudget.start)}: ${qnBudget.units.toLocaleString('en')}`)
  console.log()
}
