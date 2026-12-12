import { constantTimeEqual } from './auth/webauthn.ts'
import type { Env } from './env.ts'

/**
 * otto/mamoru#465: a self-hosted TLS front for when the public hostnames are unreachable from some networks
 * (Spanish ISPs block shared Cloudflare IPv4 addresses by IP on match days, whatever the hostname). The front
 * owns the public name on its own IP and proxies to a second custom domain of this same Worker, the edge host.
 *
 * A request on an edge host is trusted only with the shared key. It is then rewritten to the public host it
 * stands for, so everything downstream (passkey rpId, the origin check, envOfHostname) sees app or beta exactly
 * as without the front, and the client IP the front saw becomes cf-connecting-ip, so per-IP limits keep
 * working. Anything else on an edge host is refused: nobody reaches the API through it without the key.
 */
export const EDGE_HOSTS: Readonly<Record<string, string>> = {
  'edge.mamoru.lol': 'app.mamoru.lol',
  'edge-beta.mamoru.lol': 'beta.mamoru.lol',
}

export const EDGE_KEY_HEADER = 'x-mamoru-edge-key'
export const EDGE_CLIENT_IP_HEADER = 'x-mamoru-client-ip'

/** A shorter key is treated as unset: the edge hosts then refuse everything. */
const MIN_KEY_LENGTH = 32

/** IPv4 or IPv6 text, nothing else (no ports, no lists). */
const IP_TEXT = /^(?:\d{1,3}(?:\.\d{1,3}){3}|[0-9a-fA-F:.]{2,45})$/

/**
 * The request to hand to the app, or the response to send instead. Requests on any other host are returned
 * untouched.
 */
export function edgeFront(request: Request, env: Pick<Env, 'EDGE_FRONT_KEY'>): Request | Response {
  const url = new URL(request.url)
  const publicHost = EDGE_HOSTS[url.hostname.toLowerCase().replace(/\.$/, '')]
  if (!publicHost) return request

  const key = env.EDGE_FRONT_KEY ?? ''
  const sent = request.headers.get(EDGE_KEY_HEADER) ?? ''
  if (key.length < MIN_KEY_LENGTH || !constantTimeEqual(sent, key)) return new Response('Not found', { status: 404 })

  const ip = (request.headers.get(EDGE_CLIENT_IP_HEADER) ?? '').trim()
  if (!IP_TEXT.test(ip)) return new Response('Bad request', { status: 400 })

  url.hostname = publicHost
  const headers = new Headers(request.headers)
  headers.delete(EDGE_KEY_HEADER)
  headers.delete(EDGE_CLIENT_IP_HEADER)
  headers.set('cf-connecting-ip', ip)
  headers.set('host', publicHost)
  return new Request(url.toString(), {
    method: request.method,
    headers,
    body: request.method === 'GET' || request.method === 'HEAD' ? null : request.body,
    redirect: 'manual',
  })
}
