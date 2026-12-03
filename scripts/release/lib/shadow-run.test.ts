import { describe, expect, test } from 'bun:test'
import { liveStateDirOf, parseShadowArgs, shadowEnv, shadowNames, stateCopyable } from './shadow-run.ts'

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
    port: 8798,
    worktree: `/h/.local/share/mamoru-operator-shadow/${SHA}`,
    stateDir: '/h/.local/state/mamoru-operator-shadow/mamoru-operator-monad-aaaaaaaaaaaa',
    verdictFile: `/h/.local/state/mamoru-operator/shadow/mamoru-operator-monad-${SHA}.json`,
    runtimeMaxSec: 45 * 60 + 300,
  })
  expect(shadowNames({ sha: SHA, unit: 'mamoru-operator', minutes: 5 }, '/h').port).toBe(8797)
})

test('liveStateDirOf: the unit, then its env file, then the default', () => {
  expect(liveStateDirOf({ MAMORU_OPERATOR_STATE_DIR: '/u' }, 'MAMORU_OPERATOR_STATE_DIR=/f\n', '/h')).toBe('/u')
  expect(liveStateDirOf({}, 'MAMORU_OPERATOR_STATE_DIR="~/.local/state/mamoru-operator-monad"\n', '/h')).toBe('/h/.local/state/mamoru-operator-monad')
  expect(liveStateDirOf({}, '', '/h')).toBe('/h/.local/state/mamoru-operator')
})

test('stateCopyable: no backups, logs (the live decision log among them), files being written, or verdicts', () => {
  for (const f of ['accounts.json', 'relayer.key', 'bridge/journal.json']) expect(stateCopyable(f)).toBe(true)
  for (const f of ['accounts.json.bak-1', 'decisions.log', 'decisions.1.log', 'accounts.json.tmp', 'shadow', 'shadow/x.json']) expect(stateCopyable(f)).toBe(false)
})

test('shadowEnv: the live unit environment, then the shadow overrides it cannot undo', () => {
  const e = shadowEnv({ MAMORU_LIVE: '1', PORT: '8787', MAMORU_OPERATOR_STATE_DIR: '/live', MAMORU_OPERATOR_SHADOW: '0' }, { envFile: '/e', liveStateDir: '/live', stateDir: '/shadow', port: 8797, home: '/h', path: '/bin' })
  expect(e).toEqual({ MAMORU_LIVE: '1', PORT: '8797', MAMORU_OPERATOR_STATE_DIR: '/shadow', MAMORU_OPERATOR_SHADOW: '1', MAMORU_OPERATOR_ENV: '/e', MAMORU_OPERATOR_LIVE_STATE_DIR: '/live', HOME: '/h', PATH: '/bin' })
})
