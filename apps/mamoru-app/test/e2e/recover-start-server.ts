// otto/mamoru#613: what recover-start.pw.ts opens in a browser: the built app and this repo's own Worker on an empty database, for
// beta.mamoru.lol, with one account that `guardian_recovery` names. The chain and the operator are stand-ins: the operator holds
// one request as the relay does, checks who signed it, and tells how it stands by the operator's own code.
//   bun apps/mamoru-app/test/e2e/recover-start-server.ts   (prints its port; needs `vite build`)
import { join } from 'node:path'
import { encodeFunctionResult, getAddress, isAddressEqual, recoverTypedDataAddress, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { RECOVERY_MODULE, recoveryHash, recoveryTypedData } from '@mamoru/account/guardian'
import { recoveryPasskeyOwner } from '@mamoru/account/guardian/recovery'
import { safeAbi } from '@mamoru/registry'
import { recoveryModuleCode } from '../../../../packages/scenarios/recovery-module/index.ts'
import { endedStands, recoveryStands } from '../../../mamoru-operator/src/recovery-progress.ts'
import type { RecoveryRecord } from '../../../mamoru-operator/src/guardian-recovery.ts'
import { createRecoveryFile } from '../../src/web/lib/recovery-file.ts'
import { harness, PASSKEY_A, PASSKEY_B, register } from '../api/helpers.ts'
import { modulesAnswer } from '../api/recovery-modules.ts'
import { nodeSays } from '../web/nodes.ts'

/** The site a request was for, as the spec says: beta, or app. */
const HOST = 'x-test-host'
const DIST = join(import.meta.dir, '../../dist')
const WAIT = 7 * 86_400
const PASSWORD = 'a long password for the file'

const file = await createRecoveryFile(PASSWORD, { n: 2 ** 12 })
const other = await createRecoveryFile(PASSWORD, { n: 2 ** 12 })

/** What the spec changes and reads. `replaced`: the operator keeps a later recovery of the account, and none of this one. `refuse`: its code at the prepare, and `then` what changes with it. `nodes`: the next nonce of the module, as each of the three public nodes says that the browser asks itself; null, that one does not answer. `lose`: the answer to the request is lost, and the request too with 'all'. */
const at = { refuse: null as string | null, lose: false as boolean | 'all', stands: null as Partial<RecoveryRecord> | null, cancelled: false, replaced: false, then: null as object | null, nodes: [0, 0, 0] as (number | null)[] }
let record: RecoveryRecord | null = null
let requests = 0
const bodies: string[] = []

const operatorFetch = async (url: string, init?: RequestInit) => {
  const ctx = JSON.parse(Buffer.from((init!.headers as Record<string, string>)['x-mamoru-account']!, 'base64url').toString()) as { address: Address }
  const safe = getAddress(ctx.address)
  const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
  const what = url.split('/').slice(6).join('/')
  if (what === 'guardian-recovery/prepare') {
    if (at.refuse) {
      Object.assign(at, at.then)
      return Response.json({ error: 'refused', code: at.refuse }, { status: 409 })
    }
    const np = body.newPasskey as { x: Hex; y: Hex }
    const owner = recoveryPasskeyOwner(BigInt(np.x), BigInt(np.y)).address
    // As the relay: one that is not on chain is asked for again by its own passkey alone.
    if (record && !(at.stands?.state === 'sending' && isAddressEqual(getAddress(record.owner), owner))) return Response.json({ error: 'waits', code: 'RECOVERY_PENDING' }, { status: 409 })
    held = { owner, x: np.x, y: np.y, guardian: body.guardian as string, challenge: body.nonce as string }
    return Response.json({ prepareId: 'ab'.repeat(16), chainId: 8453, safe, guardian: body.guardian, newOwner: owner, recoveryNonce: '0', module: RECOVERY_MODULE, waitSeconds: WAIT, recoveryHash: recoveryHash({ chainId: 8453, safe, newOwners: [owner], nonce: 0n, module: RECOVERY_MODULE }) })
  }
  if (what === 'guardian-recovery') {
    if (at.lose === 'all') throw new Error('the connection was closed')
    requests++
    const signer = await recoverTypedDataAddress({ ...recoveryTypedData({ chainId: 8453, safe, newOwners: [getAddress(held!.owner) as Address], nonce: 0n, module: RECOVERY_MODULE }), signature: body.signature as Hex })
    if (!isAddressEqual(signer, file.address)) return Response.json({ error: 'not signed by the file', code: 'BAD_SIGNATURE' }, { status: 400 })
    const executeAfter = String(Math.floor(Date.now() / 1000) + WAIT)
    record = { ...held!, chainId: 8453, safe, recoveryNonce: '0', module: RECOVERY_MODULE, ownersBefore: [], requestedAt: new Date().toISOString(), state: 'waiting', executeAfter }
    at.stands = null
    if (at.lose) throw new Error('the connection was closed')
    return Response.json({ state: 'requested', chainId: 8453, safe, newOwner: record.owner, executeAfter })
  }
  if (what === 'guardian-recovery/progress') {
    if (!record || at.replaced || !isAddressEqual(getAddress(record.owner), getAddress(body.newOwner as string))) return Response.json(null)
    return Response.json(at.cancelled ? endedStands({ ...record, how: 'cancelled' }, WAIT) : recoveryStands({ ...record, ...at.stands }, WAIT))
  }
  return Response.json({ error: 'not found' }, { status: 404 })
}
let held: Pick<RecoveryRecord, 'owner' | 'x' | 'y' | 'guardian' | 'challenge'> | null = null

const chainFetch = async (_url: string, init: RequestInit) => {
  const req = JSON.parse(String(init.body)) as { id: number; method: string; params: [Address | { data: Hex }] }
  const [to] = req.params
  // How long a recovery waits is read from the module's own code.
  if (req.method === 'eth_getCode') return Response.json({ jsonrpc: '2.0', id: req.id, result: recoveryModuleCode(to as Address) ?? '0x' })
  if (req.method !== 'eth_call') return new Response('down', { status: 503 })
  const { data } = to as { data: Hex }
  const result = modulesAnswer(data, { [RECOVERY_MODULE.toLowerCase()]: { guardians: [file.address] } }) ?? encodeFunctionResult({ abi: safeAbi, functionName: 'getOwners', result: [file.address] })
  return Response.json({ jsonrpc: '2.0', id: req.id, result })
}

const h = harness(() => new Date(), { env: { LIVE_FUNDS: '1', OPERATOR_URL: 'https://operator.test', OPERATOR_SECRET: 'operator-secret-for-tests-only-0123456789', BASE_RPC_URLS: 'https://one.test,https://two.test' }, operatorFetch, chainFetch })
const account = async (p: typeof PASSKEY_A) => ((await (await register(h, p)).json()) as { address: Address }).address
const named = await account(PASSKEY_A)
const unnamed = await account(PASSKEY_B)
h.db.raw.exec("UPDATE accounts SET env = 'beta'")
for (const [flag, accounts] of [['second_passkey_live', null], ['approve_any_passkey', named.toLowerCase()], ['guardian_recovery', named.toLowerCase()]] as const) {
  h.db.raw.query("INSERT INTO ops_flag_changes (flag, enabled, author, reason, created_at, accounts) VALUES (?, 1, 'ot', 'test', '2026-12-04T00:00:00Z', ?)").run(flag, accounts)
}

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  async fetch(req) {
    const url = new URL(req.url)
    if (url.pathname === '/__test') {
      if (req.method === 'POST') {
        const change = (await req.json()) as { reset?: true; bound?: true } & Partial<typeof at>
        const { reset, bound, ...rest } = change
        if (reset) {
          Object.assign(at, { refuse: null, lose: false, stands: null, cancelled: false, replaced: false, then: null, nodes: [0, 0, 0] })
          record = null
          requests = 0
          bodies.length = 0
          h.db.raw.query('DELETE FROM guardian_recovery_challenges').run()
          h.db.raw.query('DELETE FROM auth_rate').run()
        }
        if (bound) h.db.raw.query("UPDATE guardian_recovery_challenges SET bound_at = 'then' WHERE new_owner IS NOT NULL").run()
        Object.assign(at, rest)
      }
      return Response.json({ named, unnamed, password: PASSWORD, file: file.keystore, other: other.keystore, record, requests, bodies })
    }
    if (url.pathname.startsWith('/__node/')) {
      const nonce = at.nodes[Number(url.pathname.at(-1)) - 1]
      const says = typeof nonce !== 'number' ? null : nodeSays(await req.json(), { chainId: 8453, module: RECOVERY_MODULE, guardian: file.address, nonce: BigInt(nonce) })
      return says ?? new Response('down', { status: 503 })
    }
    if (url.pathname.startsWith('/api/')) {
      const body = req.method === 'GET' ? undefined : await req.text()
      if (body) bodies.push(body)
      return h.app.request(`https://${req.headers.get(HOST) ?? 'beta.mamoru.lol'}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, ...(body === undefined ? {} : { body }) }, h.env)
    }
    const asset = Bun.file(join(DIST, url.pathname === '/' ? 'index.html' : url.pathname))
    return new Response((await asset.exists()) ? asset : Bun.file(join(DIST, 'index.html')))
  },
})
console.log(`port ${server.port}`)
