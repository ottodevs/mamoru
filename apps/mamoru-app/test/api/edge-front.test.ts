import { describe, expect, test } from 'bun:test'
import { EDGE_CLIENT_IP_HEADER, EDGE_KEY_HEADER, edgeFront } from '../../src/api/edge-front.ts'
import { ORIGIN, harness } from './helpers.ts'

const KEY = 'k'.repeat(48)
const env = { EDGE_FRONT_KEY: KEY }

function viaEdge(path: string, init: RequestInit = {}, host = 'edge.mamoru.lol', headers: Record<string, string> = {}) {
  return new Request(`https://${host}${path}`, {
    ...init,
    headers: { [EDGE_KEY_HEADER]: KEY, [EDGE_CLIENT_IP_HEADER]: '203.0.113.9', ...headers, ...(init.headers as Record<string, string>) },
  })
}

describe('edgeFront (otto/mamoru#465)', () => {
  test('a request on the public host is handed on untouched', () => {
    const req = new Request(`${ORIGIN}/api/session`, { headers: { 'cf-connecting-ip': '198.51.100.1' } })
    expect(edgeFront(req, env)).toBe(req)
  })

  test('the edge host without the key, with a wrong key, or with the secret unset or short: 404', () => {
    const bare = new Request('https://edge.mamoru.lol/api/session', { headers: { [EDGE_CLIENT_IP_HEADER]: '203.0.113.9' } })
    expect((edgeFront(bare, env) as Response).status).toBe(404)
    expect((edgeFront(viaEdge('/api/session', {}, 'edge.mamoru.lol', { [EDGE_KEY_HEADER]: 'x'.repeat(48) }), env) as Response).status).toBe(404)
    expect((edgeFront(viaEdge('/api/session'), {}) as Response).status).toBe(404)
    expect((edgeFront(viaEdge('/api/session', {}, 'edge.mamoru.lol', { [EDGE_KEY_HEADER]: 'short' }), { EDGE_FRONT_KEY: 'short' }) as Response).status).toBe(404)
  })

  test('host matching ignores case and a trailing dot, so neither slips past the key check', () => {
    const req = new Request('https://EDGE.mamoru.lol./api/session')
    expect((edgeFront(req, env) as Response).status).toBe(404)
  })

  test('a client IP that is not an address: 400', () => {
    for (const ip of ['', 'unknown', '203.0.113.9, 10.0.0.1', '203.0.113.9:443 x']) {
      const res = edgeFront(viaEdge('/api/session', {}, 'edge.mamoru.lol', { [EDGE_CLIENT_IP_HEADER]: ip }), env) as Response
      expect(res.status).toBe(400)
    }
  })

  test('with the key: rewritten to the public host, the front IP becomes cf-connecting-ip, the edge headers are gone', () => {
    const out = edgeFront(viaEdge('/api/session?x=1', {}, 'edge.mamoru.lol', { 'cf-connecting-ip': '192.0.2.1' }), env) as Request
    expect(out).toBeInstanceOf(Request)
    expect(out.url).toBe('https://app.mamoru.lol/api/session?x=1')
    expect(out.headers.get('cf-connecting-ip')).toBe('203.0.113.9')
    expect(out.headers.get(EDGE_KEY_HEADER)).toBeNull()
    expect(out.headers.get(EDGE_CLIENT_IP_HEADER)).toBeNull()
  })

  test('the beta edge host maps to beta, and IPv6 client addresses pass', () => {
    const out = edgeFront(viaEdge('/api/session', {}, 'edge-beta.mamoru.lol', { [EDGE_CLIENT_IP_HEADER]: '2001:db8::7' }), env) as Request
    expect(new URL(out.url).hostname).toBe('beta.mamoru.lol')
    expect(out.headers.get('cf-connecting-ip')).toBe('2001:db8::7')
  })

  test('a POST keeps its method and body', async () => {
    const out = edgeFront(viaEdge('/api/feedback', { method: 'POST', body: '{"a":1}', headers: { 'content-type': 'application/json' } }), env) as Request
    expect(out.method).toBe('POST')
    expect(await out.text()).toBe('{"a":1}')
  })

  test('through the app: the sign-in challenge names the public rpId, and the origin check passes', async () => {
    const h = harness()
    const req = viaEdge('/api/auth/challenge', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json', origin: ORIGIN } })
    const res = await h.app.request(edgeFront(req, env) as Request, undefined, h.env)
    expect(res.status).toBe(200)
    expect(((await res.json()) as { rpId: string }).rpId).toBe('app.mamoru.lol')
  })
})
