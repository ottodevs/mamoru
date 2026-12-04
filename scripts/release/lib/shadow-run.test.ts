import { describe, expect, test } from 'bun:test'
import { liveStateDirOf, parseShadowArgs, SHADOW_BOOT_MARKER_LINE, shadowEnv, shadowNames, shadowStateDirOk, shadowSupported, staleShadowDirs, stateCopyable } from './shadow-run.ts'

const SHA = 'a'.repeat(40)

describe('parseShadowArgs', () => {
  test('defaults: Base, 45 minutes, for real', () => {
    expect(parseShadowArgs([SHA])).toEqual({ sha: SHA, unit: 'mamoru-operator', minutes: 45, dryRun: false })
    expect(parseShadowArgs([SHA, '--unit', 'mamoru-operator-monad', '--minutes', '60', '--dry-run'])).toEqual({ sha: SHA, unit: 'mamoru-operator-monad', minutes: 60, dryRun: true })
    // Monad reviews every 5 min: its default run is long enough for 30 pairs.
    expect(parseShadowArgs([SHA, '--unit', 'mamoru-operator-monad'])).toMatchObject({ minutes: 90 })
  })
  test('refused: a short sha, another unit, odd minutes, a stray argument', () => {
    expect(parseShadowArgs(['abcdef1'])).toContain('all 40 characters')
    expect(parseShadowArgs([])).toContain('exactly one commit')
    expect(parseShadowArgs([SHA, '--unit', 'mamoru-operator-shadow-x'])).toContain('mamoru-operator or mamoru-operator-monad only')
    expect(parseShadowArgs([SHA, '--unit'])).toContain('needs a unit name')
    expect(parseShadowArgs([SHA, '--minutes', '2'])).toContain('5 to 240')
    expect(parseShadowArgs([SHA, '--minutes', '1.5'])).toContain('whole number')
    expect(parseShadowArgs([SHA, '--live'])).toContain('unknown argument --live')
  })
})

test('shadowNames: its own unit, port, worktree and state, never a live one', () => {
  const n = shadowNames({ sha: SHA, unit: 'mamoru-operator-monad', minutes: 45 }, '/h')
  expect(n).toEqual({
    unitName: 'mamoru-operator-shadow-mamoru-operator-monad-aaaaaaa',
    port: 18798,
    worktree: `/h/.local/share/mamoru-operator-shadow/${SHA}`,
    stateDir: '/h/.local/state/mamoru-operator-shadow/mamoru-operator-monad-aaaaaaaaaaaa',
    verdictFile: `/h/.local/state/mamoru-operator/shadow/mamoru-operator-monad-${SHA}.json`,
    runtimeMaxSec: 45 * 60 + 300,
  })
  expect(shadowNames({ sha: SHA, unit: 'mamoru-operator', minutes: 5 }, '/h').port).toBe(18797)
})

test('liveStateDirOf: the unit, then its env file, then the default', () => {
  expect(liveStateDirOf({ MAMORU_OPERATOR_STATE_DIR: '/u' }, 'MAMORU_OPERATOR_STATE_DIR=/f\n', '/h')).toBe('/u')
  expect(liveStateDirOf({}, 'MAMORU_OPERATOR_STATE_DIR="~/.local/state/mamoru-operator-monad"\n', '/h')).toBe('/h/.local/state/mamoru-operator-monad')
  expect(liveStateDirOf({}, '', '/h')).toBe('/h/.local/state/mamoru-operator')
})

test('stateCopyable: no backups, logs (the live decision log among them), files being written, or verdicts', () => {
  for (const f of ['accounts.json', 'bridge/journal.json']) expect(stateCopyable(f)).toBe(true)
  for (const f of ['accounts.json.bak-1', 'decisions.log', 'decisions.1.log', 'accounts.json.tmp', 'shadow', 'shadow/x.json']) expect(stateCopyable(f)).toBe(false)
})

test('shadowEnv: the live unit environment, then the shadow overrides it cannot undo; write switches off, the live ones passed apart', () => {
  const e = shadowEnv(
    { MAMORU_LIVE: '1', MAMORU_CHAIN_WRITES: '143', PORT: '8787', MAMORU_OPERATOR_STATE_DIR: '/live', MAMORU_OPERATOR_SHADOW: '0' },
    { envFile: '/e', liveStateDir: '/live', stateDir: '/shadow', port: 18797, home: '/h', path: '/bin', liveSwitches: { live: '1', chainWrites: '143' }, relayer: '0xabc' },
  )
  expect(e).toEqual({
    PORT: '18797',
    MAMORU_OPERATOR_STATE_DIR: '/shadow',
    MAMORU_OPERATOR_SHADOW: '1',
    MAMORU_OPERATOR_ENV: '/e',
    MAMORU_OPERATOR_LIVE_STATE_DIR: '/live',
    HOME: '/h',
    PATH: '/bin',
    // Empty, not unset: main.ts would fill an unset one from the live env file.
    MAMORU_LIVE: '0',
    MAMORU_CHAIN_WRITES: '',
    MAMORU_SHADOW_LIVE: '1',
    MAMORU_SHADOW_CHAIN_WRITES: '143',
    MAMORU_SHADOW_RELAYER_ADDRESS: '0xabc',
  })
})

test('stateCopyable never copies the live relayer key', () => {
  expect(stateCopyable('relayer.key')).toBe(false)
})

describe('review of #482: only a build with this shadow mode runs as one', () => {
  test('shadow.ts and the v2 marker in boot.ts, both', () => {
    expect(shadowSupported(true, `x\n${SHADOW_BOOT_MARKER_LINE}\n`)).toBe(true)
    expect(shadowSupported(false, SHADOW_BOOT_MARKER_LINE)).toBe(false)
    expect(shadowSupported(true, null)).toBe(false)
    expect(shadowSupported(true, "export const SHADOW_BOOT_MARKER = 'otto/mamoru#523 shadow boot v1'")).toBe(false)
    // v2 ran on a one-time copy of the live state (first Base run, 3 Dec 2026): no longer trusted.
    expect(shadowSupported(true, "export const SHADOW_BOOT_MARKER = 'otto/mamoru#523 shadow boot v2'")).toBe(false)
  })
  test('this tree carries the marker the runner looks for', async () => {
    const boot = await Bun.file(new URL('../../../apps/mamoru-operator/src/boot.ts', import.meta.url)).text()
    expect(shadowSupported(true, boot)).toBe(true)
  })
})

describe('review of #482: the state copy is removed however a run ends', () => {
  const root = '/h/.local/state/mamoru-operator-shadow'
  test('only <root>/<unit>-<sha12>, in plain characters, may be deleted by literal path', () => {
    expect(shadowStateDirOk(`${root}/mamoru-operator-${'a'.repeat(12)}`, root)).toBe(true)
    expect(shadowStateDirOk(`${root}/mamoru-operator-monad-${'a'.repeat(12)}`, root)).toBe(true)
    for (const d of [root, `${root}/`, `${root}/x`, `${root}/mamoru-operator-${'a'.repeat(12)}/..`, '/h/.local/state/mamoru-operator', `${root}/mamoru-operator-${'A'.repeat(12)}`, ''])
      expect(shadowStateDirOk(d, root)).toBe(false)
    expect(shadowStateDirOk(`/h h/x/mamoru-operator-${'a'.repeat(12)}`, '/h h/x')).toBe(false)
    expect(shadowStateDirOk(`/h/../x/mamoru-operator-${'a'.repeat(12)}`, '/h/../x')).toBe(false)
  })
  test('the sweep deletes the dirs of shadows that no longer run, and nothing else', () => {
    const sha = 'b'.repeat(12)
    expect(staleShadowDirs([`mamoru-operator-${sha}`, `mamoru-operator-monad-${sha}`, 'notes', `mamoru-operator-${'c'.repeat(12)}`], new Set([`mamoru-operator-shadow-mamoru-operator-${'c'.repeat(7)}`]))).toEqual([`mamoru-operator-${sha}`, `mamoru-operator-monad-${sha}`])
  })
})
