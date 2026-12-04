import { describe, expect, test } from 'bun:test'
import type { OpView, OwnerResponse } from '@mamoru/domain'
import { harness, register, ORIGIN, PASSKEY_A, sessionCookie } from './helpers.ts'
import { gateTier, namesTier, tierAllowed } from '../../src/api/accounts/operator.ts'

// otto/mamoru#202: the Worker carries the path to the operator's prepare and the op's steps back to the app unchanged
// (the operator's own GET /ops view is tested in apps/mamoru-operator/test/withdraw-tier.test.ts).

const LIVE = { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789' }

const served: OpView = {
  opId: 'own-4-transfer',
  kind: 'transfer',
  state: 'submitted',
  updatedAt: '2026-12-04T12:00:00.000Z',
  amountUsdc: '3000001',
  to: `0x${'c'.repeat(40)}`,
  tier: 'all',
  vaultOut: [{ vault: 'vault:gtUSDCp', amountUsdc: '2000000' }],
  unwind: [{ pool: 'pool:USDC/cbBTC/500', tokenId: '7', bps: 12 }],
  swapBack: [{ token: 'cbBTC', pool: 'pool:USDC/cbBTC/500' }],
}

function fake() {
  const bodies: string[] = []
  const fetch = async (input: string, init: RequestInit) => {
    bodies.push(typeof init.body === 'string' ? init.body : '')
    return input.includes('/ops') ? Response.json({ ops: [served] }) : Response.json({ ok: true })
  }
  return { bodies, fetch }
}

describe('the Worker and withdraw tiers (otto/mamoru#202)', () => {
  async function prepared(flag: 'on' | 'other' | 'off', raw = JSON.stringify({ to: `0x${'1'.repeat(40)}`, amountUsdc: '3000000', tier: 'savings' }), suffix = '') {
    const op = fake()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const res = await register(h, PASSKEY_A)
    const cookie = sessionCookie(res)
    const owner = (await res.json()) as OwnerResponse
    if (flag !== 'off')
      h.db.raw
        .query(`INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES ('withdraw_tiers', 1, 'ot', 'test', '2026-12-04T00:00:00Z', ?)`)
        .run(JSON.stringify([flag === 'on' ? owner.accountKey : 'acct_someone_else']))
    const r = await h.request(`/api/accounts/${owner.accountKey}/transfer/prepare${suffix}`, { method: 'POST', body: raw, cookie, headers: { 'content-type': 'application/json', origin: ORIGIN } })
    return op.bodies.length ? (JSON.parse(op.bodies.at(-1)!) as Record<string, unknown>) : { status: r.status }
  }

  test('the flag on for this Base account: tier goes to the operator as sent', async () => {
    expect(await prepared('on')).toEqual({ to: `0x${'1'.repeat(40)}`, amountUsdc: '3000000', tier: 'savings' })
  })

  test('the flag off, or on for other accounts only: the Worker drops tier, the rest goes as sent', async () => {
    expect(await prepared('off')).toEqual({ to: `0x${'1'.repeat(40)}`, amountUsdc: '3000000' })
    expect(await prepared('other')).toEqual({ to: `0x${'1'.repeat(40)}`, amountUsdc: '3000000' })
  })

  test('an escaped key ("ti\\u0065r") is a tier once parsed: dropped all the same', async () => {
    const escaped = `{"to":"0x${'1'.repeat(40)}","amountUsdc":"3000000","ti\\u0065r":"all"}`
    expect(JSON.parse(escaped).tier).toBe('all')
    expect(namesTier(escaped)).toBe(true)
    expect(await prepared('off', escaped)).toEqual({ to: `0x${'1'.repeat(40)}`, amountUsdc: '3000000' })
    expect(await prepared('other', escaped)).toEqual({ to: `0x${'1'.repeat(40)}`, amountUsdc: '3000000' })
  })

  test('no other spelling of the prepare path reaches the operator ungated (strict routing: a trailing slash is not the route)', async () => {
    expect(await prepared('off', undefined, '/')).toEqual({ status: 404 })
  })

  test('off Base the path is never honoured; a body without tier is forwarded byte for byte', () => {
    expect(tierAllowed(143, true)).toBe(false)
    expect(tierAllowed(8453, true)).toBe(true)
    expect(tierAllowed(8453, false)).toBe(false)
    const plain = '{"to":"0x1","amountUsdc":"1"}'
    expect(gateTier(plain, false)).toBe(plain)
    expect(JSON.parse(gateTier('{"to":"0x1","amountUsdc":"1","tier":"all"}', false))).toEqual({ to: '0x1', amountUsdc: '1' })
  })

  test('GET /ops gives the app tier, unwind and swapBack as the operator served them', async () => {
    const op = fake()
    const h = harness(undefined, { env: LIVE, operatorFetch: op.fetch })
    const res = await register(h, PASSKEY_A)
    const cookie = sessionCookie(res)
    const owner = (await res.json()) as OwnerResponse
    const got = (await (await h.request(`/api/accounts/${owner.accountKey}/ops?deposits=1`, { cookie })).json()) as { ops: OpView[] }
    expect(got.ops[0]).toEqual(served)
  })
})
