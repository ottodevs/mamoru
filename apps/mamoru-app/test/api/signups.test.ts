import { describe, expect, test } from 'bun:test'
import type { AppConfig, SignInChallenge } from '@mamoru/domain'
import { FIGURES_FRESH_MS, SIGNUP_GAS_WEI, SIGNUPS_KEPT } from '../../src/api/onboarding/signups.ts'
import { harness, PASSKEY_A, possessionProof, registrationProof, sessionCookie } from './helpers.ts'

// otto/mamoru#667: sign-ups closed by hand, or by themselves while the relayer cannot pay for one.

type H = ReturnType<typeof harness>
const NOW = Date.parse('2026-09-26T18:00:00Z')
const ENOUGH = SIGNUP_GAS_WEI * SIGNUPS_KEPT
let t = 0
const flag = (h: H, name: string, enabled: 0 | 1, accounts: string | null) =>
  h.db.raw.query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, ?, 'ot', 'test', ?, ?)`).run(name, enabled, `2026-09-26T01:00:${String(t++ % 60).padStart(2, '0')}Z`, accounts)
const figures = (h: H, payload: string, ageMs = 60_000) =>
  h.db.raw
    .query(`INSERT INTO operator_metrics_latest (id, payload_json, generated_at, fetched_at) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET payload_json = excluded.payload_json, generated_at = excluded.generated_at`)
    .run(payload, new Date(NOW - ageMs).toISOString(), new Date(NOW - ageMs).toISOString())
const relayer = (h: H, balanceWei: unknown, ageMs?: number) => figures(h, JSON.stringify({ operator: { relayer: { address: '0x', balanceWei } } }), ageMs)
const post = (h: H, host: string, path: string, body: unknown = {}, cookie?: string) =>
  h.app.request(`https://${host}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', origin: `https://${host}`, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) }, h.env)
const closed = async (h: H, host = 'app.mamoru.lol') => {
  const config = (await (await h.app.request(`https://${host}/api/config`, {}, h.env)).json()) as AppConfig
  const res = await post(h, host, '/api/onboarding/challenge')
  const refused = res.status === 503 && ((await res.json()) as { code?: string }).code === 'ONB_SIGNUPS_CLOSED'
  // The screen and the server always say the same.
  expect(refused).toBe(config.signupsClosed === true)
  if (!refused) expect(res.status).toBe(200)
  return refused
}

describe('sign-ups closed by hand', () => {
  test('off by default, by environment, and open again when it goes off', async () => {
    const h = harness()
    expect(await closed(h)).toBe(false)
    flag(h, 'signups_closed', 1, 'beta')
    expect(await closed(h, 'beta.mamoru.lol')).toBe(true)
    expect(await closed(h)).toBe(false)
    flag(h, 'signups_closed', 1, '*')
    expect(await closed(h)).toBe(true)
    flag(h, 'signups_closed', 0, null)
    expect(await closed(h)).toBe(false)
  })
})

describe('sign-ups gated by the relayer', () => {
  test('without the flag a short relayer changes nothing', async () => {
    const h = harness()
    relayer(h, '0')
    expect(await closed(h)).toBe(false)
  })

  test('closed under two sign-ups, open from there, and open again after a refill', async () => {
    const h = harness()
    flag(h, 'signups_gate', 1, '*')
    relayer(h, (ENOUGH - 1n).toString())
    expect(await closed(h)).toBe(true)
    relayer(h, ENOUGH.toString())
    expect(await closed(h)).toBe(false)
  })

  test('what is not known does not close: no figures, old ones, or ones that cannot be read', async () => {
    const h = harness()
    flag(h, 'signups_gate', 1, '*')
    expect(await closed(h)).toBe(false)
    relayer(h, '0', FIGURES_FRESH_MS + 1)
    expect(await closed(h)).toBe(false)
    for (const bad of ['', '-1', '0x0', 0, null]) {
      relayer(h, bad)
      expect(await closed(h)).toBe(false)
    }
    figures(h, 'not json')
    expect(await closed(h)).toBe(false)
    relayer(h, '0', FIGURES_FRESH_MS)
    expect(await closed(h)).toBe(true)
  })
})

test('who was given a challenge before they closed still gets the account, and can use it', async () => {
  const h = harness()
  const host = 'app.mamoru.lol'
  const challenge = (await (await post(h, host, '/api/onboarding/challenge')).json()) as SignInChallenge
  flag(h, 'signups_closed', 1, '*')
  expect(await closed(h)).toBe(true)
  const possess = (await (await post(h, host, '/api/onboarding/possession-challenge')).json()) as SignInChallenge
  const res = await post(h, host, '/api/onboarding/owner', { passkey: PASSKEY_A, proof: registrationProof(PASSKEY_A, challenge), possession: await possessionProof(PASSKEY_A, possess) })
  expect(res.status).toBe(201)
  const session = await h.app.request(`https://${host}/api/session`, { headers: { cookie: sessionCookie(res) } }, h.env)
  expect(((await session.json()) as { accountKey?: string }).accountKey).toBeString()
})
