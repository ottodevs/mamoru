import { describe, expect, test } from 'bun:test'
import { getAddress, zeroAddress } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import type { Address, PasskeyOwner } from '@mamoru/domain'
import { v4RemoteGuardianHash, v4RemoteGuardianTx } from '@mamoru/account/guardian/remote'
import { v4RemoteFromSpec } from '@mamoru/account/remote'
import { accountSecurity, type SecurityStatus } from '@mamoru/account/security'
import { metricsSignature } from '@mamoru/operator-auth'
import { ONE_AUTH_V4_REMOTE } from '@mamoru/policy'
import { monadRegistry } from '@mamoru/registry'
import { approvingPasskeys, hintedOwner, scopesForOperators, withCredentials } from '../../src/api/accounts/approver.ts'
import { ENGINE_SETTINGS_PATH, type EngineSettingsPayload } from '../../src/api/engine-settings.ts'
import { settleRemoval } from '../../src/api/accounts/owner-removal.ts'
import { readOpsFlagState } from '../../src/api/ops-flags.ts'
import type { AccountRow } from '../../src/api/accounts/store.ts'
import { register } from './helpers.ts'
import { approval, K1, K2, K3, preparedMove, SHARED, world } from './second-passkey-world.ts'

// otto/mamoru#613 (spec 018 RC-02, RC-05, RC-07, RC-08), behind second_passkey_live and approve_any_passkey: an approval
// names its credential, the Worker turns it into that passkey's key, and a prompt asks only for the ones that can approve.

type W = ReturnType<typeof world>
const TO = '0x5a7e00000000000000000000000000000000bbbb'
const REFUSED = { error: 'This passkey cannot approve for your account. Nothing was sent. Approve with another one.', code: 'SIGNER_NOT_OWNER' }
const NO_FACTORY = { error: 'This passkey cannot approve on this network yet. Nothing was sent. Approve with another one.', code: 'SIGNER_FACTORY_MISSING' }
const SELF = { error: 'The passkey you sign in with cannot remove itself.', code: 'SIGNER_REMOVE_SELF' }
const signer = privateKeyToAccount('0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba')
const WALLET = signer.address as Address
const FILE = getAddress(`0x5a7e${'f1'.repeat(18)}`) as Address
const key = (k: typeof K2) => ({ x: k.x, y: k.y })

async function both(o: { live?: boolean; any?: boolean; owners?: Address[] } = {}): Promise<W> {
  const w = world()
  await w.open(o.owners ?? [K2.proxy, SHARED])
  w.second()
  if (o.live) w.flag('second_passkey_live')
  if (o.any) w.flag('approve_any_passkey')
  return w
}
/** The account's wallet is one Mamoru added, so it counts as a signer. */
const walletBackup = (w: W) => w.h.db.raw.query("UPDATE account_owner_sets SET backup = ?, backup_kind = 'wallet'").run(WALLET)
const transfer = (w: W, hint?: string) => w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, { hint })
const txOf = (r: { body: Record<string, unknown> }) => r.body.ownerTx as { prepareId: string; safeTxHash: string; credentialIds?: string[] }
const posts = (w: W) => w.calls.filter((c) => c.method === 'POST')

describe('flags off: owner requests are what they were', () => {
  for (const [name, o] of [['both off', {}], ['approve_any_passkey alone', { any: true }]] as const)
    test(`${name}: one operator call per prepare, no credentials in the answer, no approver in the context, no chain read, the hint ignored`, async () => {
      const w = await both(o)
      const p = await transfer(w, K2.credentialId)
      expect([p.status, Object.keys(txOf(p)).sort()]).toEqual([200, ['chainId', 'expiresAt', 'prepareId', 'safe', 'safeTxHash', 'summary']])
      const c = await w.post('/guardian/cancel/prepare', {}, { hint: K2.credentialId })
      expect([c.status, 'credentialIds' in c.body]).toEqual([200, false])
      const sent = await w.post('/transfer', approval(K1, txOf(p), null))
      expect([sent.status, sent.body.by]).toEqual([200, SHARED])
      expect(posts(w).map((x) => [x.path, 'approver' in x.ctx])).toEqual([['/transfer/prepare', false], ['/guardian/cancel/prepare', false], ['/transfer', false]])
      expect(w.reads).toEqual([])
    })

  test("a body that names K2's credential is passed on as it came, for the operator to refuse", async () => {
    const w = await both()
    const p = await transfer(w)
    const r = await w.post('/transfer', approval(K2, txOf(p)))
    expect([r.status, r.body.code]).toEqual([400, 'BAD_SIGNATURE'])
    expect('approver' in posts(w).at(-1)!.ctx).toBe(false)
  })

  test('the status counts and names no second passkey, and a second passkey record can still be replaced', async () => {
    const w = await both()
    const st = (await w.guardian()).body
    expect(st).not.toHaveProperty('passkeysOn')
    expect(st.unusableOwners).toEqual([K2.proxy.toLowerCase()])
    expect(w.reads).toEqual([])
    expect((await w.post('/second-passkey', { credentialId: 'A'.repeat(22), ...key(K2) })).status).toBe(200)
  })
})

describe('RC-02: an approval names its credential', () => {
  test('K2 prepares and approves: the operator gets its key, never an address, and K1 still approves', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w, K2.credentialId)
    expect(txOf(p).credentialIds).toEqual([K2.credentialId, K1.credentialId])
    const sent = await w.post('/transfer', approval(K2, txOf(p)))
    expect([sent.status, sent.body.by]).toEqual([200, K2.proxy])
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([key(K2), key(K2)])
    const q = await transfer(w, K1.credentialId)
    expect(txOf(q).credentialIds).toEqual([K1.credentialId, K2.credentialId])
    expect((await w.post('/transfer', approval(K1, txOf(q)))).body.by).toBe(SHARED)
    expect(posts(w).slice(2).map((x) => 'approver' in x.ctx)).toEqual([false, false])
  })

  test("RCS-07: an assertion by K1 presented as K2's is refused", async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w, K2.credentialId)
    const r = await w.post('/transfer', approval(K1, txOf(p), K2.credentialId))
    expect([r.status, r.body.code]).toEqual([400, 'BAD_SIGNATURE'])
    expect(posts(w).at(-1)!.ctx.approver).toEqual(key(K2))
  })

  test('RCS-08: an older app names none: K1 approves as before', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w)
    const sent = await w.post('/transfer', approval(K1, txOf(p), null))
    expect([sent.status, sent.body.by]).toEqual([200, SHARED])
    expect(posts(w).every((x) => !('approver' in x.ctx))).toBe(true)
  })

  test('a credential that is not of the account never reaches the operator, on any owner route', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w)
    const before = w.calls.length
    for (const path of ['/transfer', '/activate', '/stop', '/bridge-out', '/guardian/cancel'])
      for (const id of [K3.credentialId, '', 7, null, { a: 1 }]) {
        const r = await w.post(path, { ...approval(K3, txOf(p)), credentialId: id })
        // null reads as none named: the operator then refuses K3's signature.
        if (id === null) expect(r.status).toBe(400)
        else expect([path, r.status, r.body]).toEqual([path, 409, REFUSED])
      }
    expect(w.calls.length - before).toBe(5)
  })

  test('prepared for one passkey and approved with the other: the one that signed is the one the operator checks', async () => {
    for (const [asked, signs, by] of [[K2, K1, SHARED], [K1, K2, K2.proxy]] as const) {
      const w = await both({ live: true, any: true })
      const p = await transfer(w, asked.credentialId)
      const sent = await w.post('/transfer', approval(signs, txOf(p)))
      expect([sent.status, sent.body.by]).toEqual([200, by])
    }
  })

  test("another account's passkey is refused the same", async () => {
    const w = await both({ live: true, any: true })
    const raw = w.h.db.raw
    raw.query(`INSERT INTO users (user_id, email, created_at) VALUES ('11111111-1111-4111-8111-111111111111', NULL, 'x')`).run()
    raw
      .query(`INSERT INTO accounts (account_key, user_id, chain_id, address, owners_json, passkey_credential_id, passkey_x, passkey_y, salt_nonce, preset, policy_version, created_at, env, is_test)
        SELECT 'other', '11111111-1111-4111-8111-111111111111', chain_id, '0x5a7e000000000000000000000000000000000099', owners_json, ?, ?, ?, salt_nonce, preset, policy_version, created_at, env, is_test FROM accounts WHERE account_key = ?`)
      .run(K3.credentialId, K3.x, K3.y, w.id.accountKey)
    const p = await transfer(w)
    expect((await w.post('/transfer', approval(K3, txOf(p)))).body).toEqual(REFUSED)
  })
})

describe('the two flags', () => {
  test('second_passkey_live alone: K2 cancels a recovery and approves nothing else', async () => {
    const w = await both({ live: true })
    const c = await w.post('/guardian/cancel/prepare', {}, { hint: K2.credentialId })
    expect([c.status, c.body.credentialIds]).toEqual([200, [K2.credentialId, K1.credentialId]])
    await w.post('/guardian/cancel', approval(K2, c.body))
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([key(K2), key(K2)])
    const p = await transfer(w, K2.credentialId)
    expect(txOf(p).credentialIds).toEqual([K1.credentialId])
    expect((await w.post('/transfer', approval(K2, txOf(p)))).body).toEqual(REFUSED)
  })

  test('approve_any_passkey for a list: the account in it, by key or by address, and no other', async () => {
    for (const [list, n] of [[(w: W) => w.id.accountKey, 2], [(w: W) => w.address, 2], [() => 'someone-else', 1]] as const) {
      const w = await both({ live: true })
      w.flag('approve_any_passkey', true, list(w).toLowerCase())
      expect(txOf(await transfer(w, K1.credentialId)).credentialIds).toHaveLength(n)
    }
  })
})

describe('RC-07: the prompt asks only for passkeys that can approve on that Safe', () => {
  test('K1 removed: a prepare from an old device finds K2, and names K2 alone', async () => {
    const w = await both({ live: true, any: true, owners: [K2.proxy] })
    const p = await transfer(w, K1.credentialId)
    expect([p.status, txOf(p).credentialIds]).toEqual([200, [K2.credentialId]])
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([undefined, key(K2)])
  })

  test('no passkey approves there: the refusal is the first one, after asking for each', async () => {
    const w = await both({ live: true, any: true, owners: [zeroAddress] })
    const p = await transfer(w, K2.credentialId)
    expect([p.status, p.body.code, posts(w).length]).toEqual([409, 'SIGNER_NOT_OWNER', 2])
  })

  test('one that owns the Safe where its factory is missing: that refusal is the answer, whichever came first', async () => {
    for (const hint of [K1, K2]) {
      const w = await both({ live: true, any: true })
      w.answer((c) => ({ status: 409, body: { error: 'x', code: c.ctx.approver ? 'SIGNER_FACTORY_MISSING' : 'SIGNER_NOT_OWNER' } }))
      expect([(await transfer(w, hint.credentialId)).body.code, posts(w).length]).toEqual(['SIGNER_FACTORY_MISSING', 2])
    }
  })

  test("the Safe's owners already read: only a passkey that owns it is asked for", async () => {
    const w = await both({ live: true, any: true, owners: [WALLET, K2.proxy] })
    walletBackup(w)
    await w.post('/guardian/remove/prepare', { guardian: FILE }, { hint: K1.credentialId })
    expect(posts(w).map((x) => [x.path, x.ctx.approver])).toEqual([['/guardian/remove/prepare', key(K2)]])
  })

  test('any other refusal is the answer at once', async () => {
    const w = await both({ live: true, any: true })
    w.answer(() => ({ status: 409, body: { error: 'x', code: 'STOPPED' } }))
    expect([(await transfer(w)).body.code, posts(w).length]).toEqual(['STOPPED', 1])
  })

  test('owners that cannot be read, or a factory that is not there: only the passkey the operator accepted', async () => {
    const w = await both({ live: true, any: true })
    w.broken.set('base-rpc', 'down')
    expect(txOf(await transfer(w, K1.credentialId)).credentialIds).toEqual([K1.credentialId])
    w.broken.clear()
    w.chain[8453] = { owners: [K2.proxy, SHARED], nonce: 3n, factory: false }
    expect(txOf(await transfer(w, K1.credentialId)).credentialIds).toEqual([K1.credentialId])
  })

  test('a read of the account that fails after the prepare: the prepare is still answered, for the passkey the operator accepted', async () => {
    const w = await both({ live: true, any: true })
    w.monad([K2.proxy, SHARED])
    const sleeve = { hint: K2.credentialId, key: `${w.id.accountKey}@143` }
    const ask = () => w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, sleeve)
    expect(txOf(await ask()).credentialIds).toEqual([K2.credentialId, K1.credentialId])
    w.answer(() => (w.fail(/FROM accounts/), null))
    const p = await ask()
    expect([p.status, txOf(p).credentialIds]).toEqual([200, [K2.credentialId]])
  })

  test('per network: the Safe on Monad names who can approve on Monad', async () => {
    const w = await both({ live: true, any: true })
    w.monad([SHARED])
    const p = await w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, { hint: K2.credentialId, key: `${w.id.accountKey}@143` })
    // The operator there refused K2 and took K1; the read of the Monad Safe adds nobody.
    expect(posts(w).map((x) => x.ctx.approver)).toEqual([key(K2), undefined])
    expect([p.status, txOf(p).credentialIds]).toEqual([200, [K1.credentialId]])
  })
})

describe('RC-07: a passkey that cannot approve on another network is passed over for one that can', () => {
  for (const path of ['/bridge-out', '/eth-convert', '/ethereum-sibling'])
    test(`${path} on Ethereum, where the second passkey is not an owner yet: K1 is asked for`, async () => {
      const w = await both({ live: true, any: true })
      w.chain[1] = { owners: [SHARED], nonce: 0n }
      w.answer((c) => (c.path === `${path}/prepare` && c.ctx.approver ? { status: 409, body: REFUSED } : null))
      const p = await w.post(`${path}/prepare`, { to: TO, amountUsdc: '1' }, { hint: K2.credentialId })
      expect([posts(w).map((x) => x.ctx.approver), p.status === 409]).toEqual([[key(K2), undefined], false])
    })

  test('the follow that adds the second passkey on Ethereum', async () => {
    const w = await both({ live: true, any: true })
    w.chain[1] = { owners: [SHARED], nonce: 0n }
    const f = await w.post('/backup-owner/follow', { chainId: 1 }, { hint: K2.credentialId })
    expect([f.body.state, (f.body.prepared as { credentialIds: string[] }).credentialIds]).toEqual(['sign', [K1.credentialId]])
  })

  test('otto/mamoru#676: what the prepare on Base says of the next networks names who can approve on each, never the one that goes, and leaves out a Safe that nobody can approve on', async () => {
    type Next = { chainId: number; prepared: { credentialIds: string[] } }
    const nextOf = async (w: W, owner: Address, hint?: string) => {
      const p = await w.post('/signers/remove/prepare', { owner }, { hint })
      expect([p.status, p.body.code]).toEqual([200, undefined])
      return ((p.body.next ?? []) as Next[]).map((n) => [n.chainId, n.prepared.credentialIds])
    }
    const all = [WALLET, K2.proxy, SHARED]
    const at = async (owners: Address[]) => {
      const w = await both({ live: true, any: true, owners })
      walletBackup(w)
      w.monad(owners)
      w.chain[1] = { owners, nonce: 0n }
      return w
    }
    const w = await at(all)
    expect(await nextOf(w, WALLET, K2.credentialId)).toEqual([[143, [K2.credentialId, K1.credentialId]], [1, [K2.credentialId, K1.credentialId]]])
    expect(await nextOf(w, WALLET, K1.credentialId)).toEqual([[143, [K1.credentialId, K2.credentialId]], [1, [K1.credentialId, K2.credentialId]]])
    expect(await nextOf(w, K2.proxy, K1.credentialId)).toEqual([[143, [K1.credentialId]], [1, [K1.credentialId]]])
    // The passkey factory is not on Monad: the second passkey approves nothing there, and is not asked for.
    const added = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d')
    const nextOfAdd = async (w: W, hint: string) => {
      const c = (await w.post('/backup-owner/challenge', { address: added.address, kind: 'wallet' }, { hint })).body as { nonce: string; message: string }
      const p = await w.post('/backup-owner/prepare', { nonce: c.nonce, proof: { kind: 'wallet', address: added.address, message: c.message, signature: await added.signMessage({ message: c.message }) } }, { hint })
      expect([p.status, p.body.code]).toEqual([200, undefined])
      return ((p.body.next ?? []) as Next[]).map((n) => [n.chainId, n.prepared.credentialIds])
    }
    w.chain[143] = { ...w.chain[143]!, factory: false }
    expect(await nextOfAdd(w, K2.credentialId)).toEqual([[143, [K1.credentialId]], [1, [K2.credentialId, K1.credentialId]]])
    // otto/mamoru#671: nor does it count there, so without the wallet the first one would be the only signer on Monad: refused on Base already, with the file or not.
    const few = await at(all)
    few.chain[143] = { ...few.chain[143]!, factory: false }
    for (const file of [false, true]) {
      if (file) (few.guardians.push(FILE), (few.guardiansThere[143] = [FILE]))
      const r = await few.post('/signers/remove/prepare', { owner: WALLET }, { hint: K1.credentialId })
      expect([file, r.status, r.body.code]).toEqual([file, 409, 'SIGNER_OTHER_NETWORKS'])
    }
    // With the first one gone nobody approves there: Monad is asked for after Base, which says why.
    const gone = await at([WALLET, K2.proxy])
    gone.chain[143] = { ...gone.chain[143]!, factory: false }
    expect(await nextOfAdd(gone, K2.credentialId)).toEqual([[1, [K2.credentialId]]])
  })

  test('otto/mamoru#671: the signer that Base let go is let go on every other network, with the second passkeys switched off in between too', async () => {
    const other = `0x5a7e${'2d'.repeat(18)}` as Address
    const asked: string[] = []
    // The passkey factory is not on Monad, so there a second passkey is an owner that signs nothing.
    for (const more of [[WALLET], [WALLET, other], [WALLET, K2.proxy], [K2.proxy, K3.proxy], [WALLET, K2.proxy, K3.proxy]])
      for (const gone of more)
        for (const at of [[143, 1], [1]])
          for (const [before, after] of [[true, true], [true, false], [false, true], [false, false]] as const) {
            const owners = [...more, SHARED]
            const w = world()
            w.noFactory.add(143)
            await w.open(owners)
            for (const k of [K2, K3]) if (owners.includes(k.proxy)) (w.h.db.raw.exec('DELETE FROM account_owner_sets'), w.second(k))
            w.h.db.raw.query("INSERT OR IGNORE INTO account_owner_sets (account_key, backup, backup_kind, verified_at, updated_at, owners_json) VALUES (?, ?, 'wallet', 'x', 'x', ?)").run(w.id.accountKey, WALLET, JSON.stringify(owners))
            for (const o of [WALLET, other]) if (owners.includes(o)) w.h.db.raw.query("INSERT INTO account_signer_kinds (account_key, signer, kind, proven_at) VALUES (?, ?, 'wallet', 'x')").run(w.id.accountKey, o.toLowerCase())
            w.flag('second_passkey_live')
            w.flag('approve_any_passkey', before)
            for (const id of at) id === 143 ? w.monad(owners) : (w.chain[id] = { owners, nonce: 0n })
            const p = await w.post('/signers/remove/prepare', { owner: gone })
            if (p.status === 409) continue
            expect((await w.post('/signers/remove', approval(K1, p.body))).status).toBe(200)
            w.flag('approve_any_passkey', after)
            // Another sign-in, for the passkey that went took the sessions with it.
            const cookie = (await w.signIn(K1)).cookie!
            for (const chainId of at) {
              const f = await w.post('/backup-owner/follow', { chainId }, { cookie })
              const s = f.body.prepared ? await w.post('/backup-owner/follow/submit', { chainId, ...approval(K1, f.body.prepared as object) }, { cookie }) : f
              asked.push([owners.length, owners.indexOf(gone), at.length, before, after, chainId].join())
              expect([asked.at(-1), s.body.state ?? s.body.code, w.chain[chainId]!.owners]).toEqual([asked.at(-1), 'done', w.chain[8453]!.owners])
            }
          }
    // Base lets go of one only where two ways to sign are left on every network, so these are fewer than there are.
    expect(asked.length).toBeGreaterThan(40)
    expect(asked.filter((a) => a.endsWith('143')).length).toBeGreaterThan(10)
  }, 60_000)

  test('otto/mamoru#671: a Safe that could not let the signer go says so before Base is asked, whenever the second passkeys are switched off', async () => {
    const owners = [WALLET, K2.proxy, SHARED]
    const says: string[] = []
    // Off from the n-th read of a chain on: n past the last one is never.
    for (let n = 0; says.at(-1) !== `200 1 after ${n - 1}`; n++) {
      const w = await both({ live: true, any: true, owners })
      walletBackup(w)
      w.chain[1] = { owners, nonce: 0n }
      let reads = 0
      w.onRead(async () => void (reads++ === n && w.flag('approve_any_passkey', false)))
      const p = await w.post('/signers/remove/prepare', { owner: WALLET }, { hint: K1.credentialId })
      const next = ((p.body.next ?? []) as { chainId: number }[]).map((x) => x.chainId).join()
      says.push(p.status === 200 ? `200 ${next} ${reads <= n ? `after ${n}` : 'then'}` : `${p.status} ${p.body.code}`)
      // Let go on Base, it goes on Ethereum too: both are asked for. Refused, nothing was prepared on either.
      expect([n, says.at(-1)]).toEqual([n, expect.stringMatching(/^(200 1 (then|after \d+)|409 SIGNER_(OTHER_NETWORKS|LAST_METHOD))$/)])
      expect([n, posts(w).length]).toEqual([n, p.status === 200 ? 1 : 0])
      if (p.body.code === 'SIGNER_LAST_METHOD') expect(p.body.error).toStartWith('Your account on Ethereum would be left with one way in.')
      expect(n).toBeLessThan(60)
    }
    // Switched off after Base's count and before the one of Ethereum.
    expect(says).toContain('409 SIGNER_LAST_METHOD')
  }, 60_000)

  test('no hint, or one that is no owner: the signer that asks a removal is one the Safe has', () => {
    const row = { chain_id: 8453 } as AccountRow
    const pass = (k: typeof K2, kind: 'creation' | 'second') => ({ kind, credentialId: k.credentialId, x: k.x, y: k.y })
    const a = (hint: string | null) => ({ row, creation: pass(K1, 'creation'), passkeys: [pass(K1, 'creation'), pass(K2, 'second')], hint })
    expect([null, K1.credentialId, 'x'].map((h) => hintedOwner(a(h), [WALLET, K2.proxy]))).toEqual([K2.proxy, K2.proxy, K2.proxy])
    expect([null, K1.credentialId, K2.credentialId].map((h) => hintedOwner(a(h), [K2.proxy, SHARED]))).toEqual([SHARED, SHARED, K2.proxy])
    expect([hintedOwner(a(null), [WALLET]), hintedOwner(null, [SHARED])]).toEqual([null, null])
  })
})

describe('RC-08: when a second passkey counts', () => {
  const security = (st: Record<string, unknown>) => {
    const s = accountSecurity(st as unknown as SecurityStatus, false)
    if (!s.known) throw new Error('unknown')
    return s
  }

  test('RCS-10: on Base and not on Ethereum it does not count, and the status says where it is missing; on both it does', async () => {
    const w = await both({ live: true, any: true })
    w.chain[1] = { owners: [SHARED], nonce: 0n }
    const st = (await w.guardian()).body as Record<string, unknown> & { passkeysOn: { chainId: number; passkeys: { owner: string; credentialId: string }[] }[] }
    expect(st.passkeysOn.map((s) => [s.chainId, s.passkeys.map((p) => p.credentialId)])).toEqual([[8453, [K1.credentialId, K2.credentialId]], [1, [K1.credentialId]]])
    expect(st.unusableOwners).toEqual([K2.proxy.toLowerCase()])
    expect([security(st).secondSigner, security(st).partial]).toEqual([false, [{ owner: K2.proxy.toLowerCase(), missing: [1] }]])
    w.chain[1] = { owners: [K2.proxy, SHARED], nonce: 1n }
    const now = (await w.guardian()).body
    expect(now.unusableOwners).toEqual([])
    expect([security(now).secondSigner, security(now).partial]).toEqual([true, undefined])
  })

  test('providers behind the block the owners are known at: a passkey that went is not listed, nor asked for', async () => {
    const w = await both({ live: true, any: true })
    const row = () => w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
    const c = { env: w.h.env, var: { chainFetch: w.chainFetch } } as never
    const cookie = await k1Gone(w)
    const now = [{ chainId: 8453, passkeys: [{ owner: K2.proxy.toLowerCase(), credentialId: K2.credentialId }] }]
    expect((await approvingPasskeys(c, row()))?.perSafe).toEqual(now)
    for (const p of ['base-rpc1', 'base-rpc2']) w.broken.set(p, { owners: [K2.proxy, SHARED], behind: 10 })
    // Not read, so nobody is said to approve there; the prompt is for the one the operator took.
    expect((await approvingPasskeys(c, row()))?.perSafe).toEqual([])
    expect((await w.guardian(cookie)).body.passkeysOn).toEqual([])
    const p = await w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, { cookie, hint: K2.credentialId })
    expect(txOf(p).credentialIds).toEqual([K2.credentialId])
  })

  test('approve_any_passkey off for the account: the status names the first passkey on Base, so the app knows which one it is', async () => {
    const w = await both({ live: true })
    const st = (await w.guardian()).body
    expect(st.passkeysOn).toEqual([{ chainId: 8453, passkeys: [{ owner: SHARED.toLowerCase(), credentialId: K1.credentialId }] }])
    expect(st.unusableOwners).toEqual([K2.proxy.toLowerCase()])
  })

  test('with no Safe on Ethereum, Base is enough; a Monad Safe without it is not', async () => {
    const w = await both({ live: true, any: true })
    expect((await w.guardian()).body.unusableOwners).toEqual([])
    w.monad([SHARED])
    expect((await w.guardian()).body.unusableOwners).toEqual([K2.proxy.toLowerCase()])
  })

  test("a Monad Safe of the account's own row that shows no code is missing, not absent; the V4 remote's is created by its first use", async () => {
    for (const [policyId, counts] of [['p', false], [ONE_AUTH_V4_REMOTE, true]] as const) {
      const w = await both({ live: true, any: true })
      w.monad([], policyId)
      w.chain[143] = null
      expect([policyId, (await w.guardian()).body.unusableOwners]).toEqual([policyId, counts ? [] : [K2.proxy.toLowerCase()]])
    }
  })

  test('flags that cannot be read: the panel says nothing of passkeys, as with the flag off', async () => {
    const w = await both({ live: true, any: true })
    w.fail(/ops_flag/)
    const st = await w.guardian()
    expect([st.status, st.body.unusableOwners, 'passkeysOn' in st.body]).toEqual([200, [K2.proxy.toLowerCase()], false])
    // Null, as while it is off: not "none of them can".
    expect(await approvingPasskeys({ env: w.h.env } as never, {} as never)).toBeNull()
  })

  test('not counted on a guess: a network that cannot be read, or either flag off', async () => {
    const w = await both({ live: true, any: true })
    w.broken.set('eth-rpc', 'down')
    expect((await w.guardian()).body.unusableOwners).toEqual([K2.proxy.toLowerCase()])
    w.broken.clear()
    w.flag('approve_any_passkey', false)
    expect((await w.guardian()).body.unusableOwners).toEqual([K2.proxy.toLowerCase()])
  })
})

describe('recording a second passkey once it signs in', () => {
  test('its id is never replaced, and one named anywhere else is refused with the answer of a passkey that is no signer', async () => {
    const w = await both({ live: true })
    expect((await w.post('/second-passkey', { credentialId: K2.credentialId, ...key(K2) })).status).toBe(200)
    expect((await w.post('/second-passkey', { credentialId: 'A'.repeat(22), ...key(K2) })).status).toBe(409)
    w.h.db.raw.query('DELETE FROM second_passkeys').run()
    const taken = await w.post('/second-passkey', { credentialId: K1.credentialId, ...key(K2) })
    const stranger = await w.post('/second-passkey', { credentialId: K3.credentialId, ...key(K3) })
    expect([taken.status, taken.body]).toEqual([409, stranger.body])
    expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM second_passkeys').get()).toEqual({ n: 0 })
  })

  test('flag off: an id named anywhere else is refused too, whoever names it', async () => {
    const names: [string, (w: W) => unknown][] = [
      ['an account', () => undefined],
      ['a recovery', (w) => w.recovery(K3)],
      ['a second passkey', (w) => w.second(K3, 'other')],
      ['a sign-up', (w) => register(w.h, { credentialId: K3.credentialId, x: K3.x, y: K3.y }, { body: (b) => ({ ...b, secondMethod: true }) })],
    ]
    for (const [who, name] of names) {
      const w = await both()
      await name(w)
      const id = who === 'an account' ? K1.credentialId : K3.credentialId
      const r = await w.post('/second-passkey', { credentialId: id, ...key(K2) })
      expect([who, r.status, r.body.code]).toEqual([who, 409, 'SECOND_PASSKEY_NOT_CONFIRMED'])
      expect((await w.post('/second-passkey', { credentialId: 'A'.repeat(22), ...key(K2) })).status).toBe(200)
    }
  })

  test('flag off, before the table of recoveries exists: recorded as before', async () => {
    const w = await both()
    w.unguarded()
    w.h.db.raw.exec('DROP TABLE guardian_recovery_challenges')
    expect((await w.post('/second-passkey', { credentialId: 'A'.repeat(22), ...key(K2) })).status).toBe(200)
  })
})

/** K1 is gone from the home and Mamoru knows: what a removal of it leaves, as T4 and T5 will allow one, and as a recovery does. */
async function k1Gone(w: W): Promise<string> {
  w.h.db.raw.query("INSERT INTO account_owner_removals (account_key, owner, owners_before, state, named_at, updated_at) VALUES (?, ?, ?, 'named', 'x', 'x')").run(w.id.accountKey, SHARED, JSON.stringify([K2.proxy, SHARED]))
  w.chain[8453] = { owners: [K2.proxy], nonce: 4n }
  const row = w.h.db.raw.query('SELECT * FROM accounts WHERE account_key = ?').get(w.id.accountKey) as AccountRow
  expect(await settleRemoval(w.h.env, w.chainFetch, row, 'x')).toEqual({ state: 'done' })
  return (await w.signIn(K2)).cookie!
}

describe('removing a passkey', () => {
  test('the one the account was created with stays for now, whoever asks and with a reason: a Safe not created yet would have it', async () => {
    for (const monad of [false, true]) {
      const w = await both({ live: true, any: true })
      if (monad) w.monad([K2.proxy, SHARED])
      const r = await w.post('/signers/remove/prepare', { owner: SHARED }, { hint: K2.credentialId })
      expect([r.status, r.body]).toEqual([409, { error: 'Your first passkey cannot be removed yet. On a network your account has not used so far, your account would still open with it. Your other signers keep working.', code: 'SIGNER_FIRST_PASSKEY' }])
      expect((await w.post('/signers/remove/prepare', { owner: SHARED }, { hint: K1.credentialId })).body).toEqual(SELF)
      expect(posts(w)).toEqual([])
      expect(w.h.db.raw.query('SELECT COUNT(*) AS n FROM account_owner_removals').get()).toEqual({ n: 0 })
    }
    const off = await both()
    expect((await off.post('/signers/remove/prepare', { owner: SHARED }, { hint: K2.credentialId })).body).toEqual(SELF)
  })

  test('K1 removes K2 on Base; K2 cannot remove itself', async () => {
    const w = await both({ live: true, any: true })
    expect((await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint: K2.credentialId })).body).toEqual(SELF)
    const p = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint: K1.credentialId })
    expect([p.status, p.body.credentialIds]).toEqual([200, [K1.credentialId]])
  })

  test('its approval names a credential of the account, or nothing is sent', async () => {
    const w = await both({ live: true, any: true })
    const p = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint: K1.credentialId })
    const n = w.calls.length
    expect((await w.post('/signers/remove', { owner: K2.proxy, ...approval(K3, p.body) })).body).toEqual(REFUSED)
    expect(w.calls.length).toBe(n)
    expect(w.epoch()).toBe(0)
  })

  test('the last passkey that owns the Safe does not go by asking for one that does not: refused before the operator', async () => {
    const w = await both({ live: true, any: true, owners: [WALLET, K2.proxy] })
    for (const hint of [undefined, K1.credentialId, K2.credentialId]) expect((await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint })).body).toEqual(SELF)
    expect(posts(w)).toEqual([])
  })

  test('nor at the submit: a prepare for K1, approved with the passkey that goes, is not sent', async () => {
    const w = await both({ live: true, any: true })
    const p = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint: K1.credentialId })
    const n = w.calls.length
    expect((await w.post('/signers/remove', { owner: K2.proxy, ...approval(K2, p.body) })).body).toEqual(SELF)
    expect([w.calls.length, w.epoch()]).toEqual([n, 0])
    expect((await w.post('/signers/remove', { owner: K2.proxy, ...approval(K1, p.body) })).status).toBe(200)
  })

  test('nor on the next network: not sent, and its hold is still there to approve', async () => {
    const w = await both({ live: true, any: true })
    const cookie = await k1Gone(w)
    w.chain[1] = { owners: [K2.proxy, SHARED], nonce: 0n }
    // One passkey is left there, and what the home has too beside it.
    w.guardians.push(FILE)
    w.guardiansThere[1] = [FILE]
    const f = await w.post('/backup-owner/follow', { chainId: 1 }, { cookie, hint: K1.credentialId })
    const tx = f.body.prepared as { credentialIds: string[]; prepareId: string; safeTxHash: string }
    expect([f.body.state, tx.credentialIds]).toEqual(['sign', [K2.credentialId]])
    const n = w.calls.length
    const hold = () => (w.h.db.raw.query('SELECT state FROM backup_follow_holds').get() as { state: string }).state
    // By its name, and by naming none (the creation passkey).
    for (const as of [K1.credentialId, null]) expect((await w.post('/backup-owner/follow/submit', { chainId: 1, ...approval(K1, tx, as) }, { cookie })).body).toEqual(SELF)
    expect([w.calls.length, hold()]).toEqual([n, 'prepared'])
    expect((await w.post('/backup-owner/follow/submit', { chainId: 1, ...approval(K3, tx) }, { cookie })).body).toEqual(REFUSED)
    expect(hold()).toBe('prepared')
    await w.post('/backup-owner/follow/submit', { chainId: 1, ...approval(K2, tx) }, { cookie })
    expect(w.chain[1]!.owners).toEqual([K2.proxy])
  })
})

describe('an account whose first passkey is gone approves with the others, whatever approve_any_passkey says', () => {
  for (const [name, scope] of [['off', null], ['on for others', 'someone-else']] as const)
    test(`${name}: K2 approves on Base and on Monad, and the operators are told the account is in scope`, async () => {
      const w = await both({ live: true })
      if (scope) w.flag('approve_any_passkey', true, scope)
      const served = async () => scopesForOperators(w.h.db, await readOpsFlagState(w.h.db))
      // Its owners are kept from its first sign-in, the first passkey among them: not in scope for that.
      await w.signIn(K1)
      expect(w.kept()).toContain(SHARED.toLowerCase())
      expect((await transfer(w, K2.credentialId)).body.ownerTx).toMatchObject({ credentialIds: [K1.credentialId] })
      expect((await served()).approve_any_passkey).toEqual(scope ? [scope] : undefined)
      const cookie = await k1Gone(w)
      expect((await served()).approve_any_passkey).toEqual([...(scope ? [scope] : []), w.id.accountKey])
      const p = await w.post('/transfer/prepare', { to: TO, amountUsdc: '1' }, { cookie, hint: K2.credentialId })
      expect([p.status, txOf(p).credentialIds]).toEqual([200, [K2.credentialId]])
      const sent = await w.post('/transfer', approval(K2, txOf(p)), { cookie })
      expect([sent.status, sent.body.by]).toEqual([200, K2.proxy])
      w.monad([K2.proxy, SHARED])
      w.guardians.push(FILE)
      w.guardiansThere[143] = [FILE]
      const f = await w.post('/backup-owner/follow', { chainId: 143 }, { cookie, hint: K2.credentialId })
      expect([f.body.state, (f.body.prepared as { credentialIds: string[] }).credentialIds]).toEqual(['sign', [K2.credentialId]])
    })

  test('the scope the operators read is left as it is for everyone, and while second passkeys do not sign in', async () => {
    const w = await both({ live: true })
    await k1Gone(w)
    const served = async () => scopesForOperators(w.h.db, await readOpsFlagState(w.h.db))
    // What they pull, over HTTP.
    const secret = w.h.env.OPERATOR_SECRET!
    const res = await w.h.request(ENGINE_SETTINGS_PATH, { headers: { 'x-mamoru-sig': await metricsSignature(secret, 'GET', ENGINE_SETTINGS_PATH, Math.floor(w.now().getTime() / 60_000)) } })
    expect([res.status, ((await res.json()) as EngineSettingsPayload).scopedFlags?.approve_any_passkey]).toEqual([200, [w.id.accountKey]])
    w.flag('approve_any_passkey', true, '*')
    expect((await served()).approve_any_passkey).toBeNull()
    w.flag('approve_any_passkey', false)
    w.flag('second_passkey_live', false)
    expect(await served()).toEqual({})
  })
})

describe('who approves cannot be read: 503 and nothing sent, never "the creation passkey"', () => {
  test('every prepare and every submit', async () => {
    const w = await both({ live: true, any: true })
    const p = await transfer(w, K2.credentialId)
    const rm = await w.post('/signers/remove/prepare', { owner: K2.proxy }, { hint: K1.credentialId })
    const n = posts(w).length
    for (const broken of [/ops_flag/, /SELECT credential_id, x, y FROM second_passkeys/]) {
      w.fail(broken)
      for (const [path, body] of [
        ['/transfer/prepare', { to: TO, amountUsdc: '1' }],
        ['/transfer', approval(K2, txOf(p))],
        ['/guardian/cancel/prepare', {}],
        ['/guardian/cancel', approval(K2, txOf(p))],
        ['/guardian/remove/prepare', { guardian: FILE }],
        ['/signers/remove/prepare', { owner: K2.proxy }],
        ['/signers/remove', { owner: K2.proxy, ...approval(K1, rm.body) }],
      ] as const) {
        const r = await w.post(path, body)
        expect([path, r.status, r.body]).toEqual([path, 503, { error: 'Mamoru could not read who approves for your account just now. Nothing was sent. Try again.', code: 'SIGNER_NOT_READ' }])
      }
    }
    expect(posts(w).length).toBe(n)
    w.fail(null)
    expect((await w.post('/transfer', approval(K2, txOf(p)))).status).toBe(200)
  })
})

describe('the recovery file on the Monad remote', () => {
  /** The operator's prepare for the remote over `set`, as the home operator derives it. */
  const remote = (w: W, set: Address[]) => {
    const spec = { chainId: 143, policyId: ONE_AUTH_V4_REMOTE, sessionKey: getAddress('0x00000000000000000000000000000000005e55e5'), validAfter: 0, validUntil: 0, capUsdc: '1000000000', home: w.address, homeDomain: 6 }
    const passkey: PasskeyOwner = { credentialId: K1.credentialId, x: K1.x, y: K1.y }
    const at = v4RemoteFromSpec({ address: w.address, owners: set, passkey }, spec, monadRegistry, 8453).address
    const tx = v4RemoteGuardianTx({ address: at }, set, FILE, monadRegistry)
    // What it has when it is deployed; no code there otherwise.
    w.elsewhere.add(at.toLowerCase())
    return { chainId: 143, remote: at, guardian: FILE, step: 'presign', tx: { to: tx.to, value: '0', data: tx.data, operation: tx.operation, nonce: tx.nonce.toString() }, safeTxHash: v4RemoteGuardianHash({ address: at, chainId: 143 }, set, FILE, monadRegistry), offer: { chainId: 143, address: at, spec } }
  }
  async function open(set: Address[], o: Parameters<typeof both>[0] = { live: true, any: true }) {
    const w = await both({ ...o, owners: set })
    w.h.db.raw.query('UPDATE accounts SET guardian = ?').run(FILE)
    w.guardians.push(FILE)
    w.answer((c) => (c.path === '/guardian/remote/prepare' ? { status: 200, body: remote(w, set) } : c.path === '/guardian/remote' ? { status: 200, body: { state: 'done' } } : null))
    return w
  }

  test('a remote that is not deployed names the passkeys of the owners it will have; the approval goes with its key, and only its signature', async () => {
    const w = await open([K2.proxy, SHARED])
    const p = await w.post('/guardian/remote/prepare', {}, { hint: K2.credentialId })
    expect([p.status, p.body.credentialIds]).toEqual([200, [K2.credentialId, K1.credentialId]])
    const sent = await w.post('/guardian/remote', { signature: `0x${'ab'.repeat(65)}`, credentialId: K2.credentialId })
    expect(sent.status).toBe(200)
    expect(posts(w).map((x) => [x.path, x.ctx.approver])).toEqual([['/guardian/remote/prepare', key(K2)], ['/guardian/remote', key(K2)]])
    expect(posts(w).at(-1)!.body).toEqual({ signature: `0x${'ab'.repeat(65)}` })
    const n = w.calls.length
    expect((await w.post('/guardian/remote', { signature: `0x${'ab'.repeat(65)}`, credentialId: K3.credentialId })).body).toEqual(REFUSED)
    expect(w.calls.length).toBe(n)
  })

  test('without K1 among those owners K2 alone is asked for; with no passkey of the account there, nothing is prepared to sign', async () => {
    const w = await open([K2.proxy])
    expect((await w.post('/guardian/remote/prepare', {}, { hint: K1.credentialId })).body.credentialIds).toEqual([K2.credentialId])
    const none = await open([WALLET])
    expect((await none.post('/guardian/remote/prepare', {}, { hint: K1.credentialId })).body).toEqual(REFUSED)
  })

  test('a deployed remote names the passkeys that own it now, not the ones of the recorded set', async () => {
    const w = await open([K2.proxy, SHARED])
    const ask = async (owners: Address[], hint = K1) => {
      w.chain[143] = { owners, nonce: 0n }
      return (await w.post('/guardian/remote/prepare', {}, { hint: hint.credentialId })).body
    }
    expect((await ask([K2.proxy])).credentialIds).toEqual([K2.credentialId])
    expect((await ask([SHARED], K2)).credentialIds).toEqual([K1.credentialId])
    expect((await ask([WALLET, K2.proxy, SHARED], K2)).credentialIds).toEqual([K2.credentialId, K1.credentialId])
    expect(await ask([WALLET, K3.proxy])).toEqual(REFUSED)
  })

  test('no passkey factory there: the first passkey alone; a second one that owns it cannot approve yet, deployed or not', async () => {
    const w = await open([K2.proxy, SHARED])
    w.noFactory.add(143)
    expect((await w.post('/guardian/remote/prepare', {}, { hint: K2.credentialId })).body.credentialIds).toEqual([K1.credentialId])
    w.chain[143] = { owners: [K2.proxy], nonce: 0n }
    const p = await w.post('/guardian/remote/prepare', {}, { hint: K2.credentialId })
    expect([p.status, p.body]).toEqual([409, NO_FACTORY])
    const alone = await open([K2.proxy])
    alone.noFactory.add(143)
    expect((await alone.post('/guardian/remote/prepare', {}, { hint: K2.credentialId })).body).toEqual(NO_FACTORY)
  })

  test('a remote that cannot be read: nobody is named on a guess', async () => {
    const w = await open([K2.proxy, SHARED])
    w.broken.set('monad-rpc1', 'down')
    const p = await w.post('/guardian/remote/prepare', {}, { hint: K1.credentialId })
    expect([p.status, p.body.code, 'tx' in p.body]).toEqual([503, 'CHAIN_UNREADABLE', false])
  })

  test('with nothing to sign there, the answer passes as it came and nothing is read', async () => {
    const w = await open([K2.proxy, SHARED])
    const { tx: _, safeTxHash: __, ...rest } = remote(w, [K2.proxy, SHARED])
    w.answer(() => ({ status: 200, body: { ...rest, step: 'present' } }))
    expect((await w.post('/guardian/remote/prepare', {})).body).toEqual({ ...rest, step: 'present' })
    expect(w.reads).toEqual([])
  })

  test('no other answer of the operator is read as a Safe by a field named `remote`', async () => {
    const w = await both({ live: true, any: true })
    const row = w.h.db.raw.query('SELECT * FROM accounts').get() as AccountRow
    const [k1, k2] = [K1, K2].map((k, i) => ({ kind: i ? ('second' as const) : ('creation' as const), credentialId: k.credentialId, ...key(k) }))
    const c = { env: w.h.env, var: { chainFetch: w.chainFetch } } as never
    const a = { row, creation: k1!, passkeys: [k1!, k2!], hint: null }
    expect(await withCredentials(c, a, k1!, { chainId: 8453, remote: w.address })).toEqual({ chainId: 8453, remote: w.address, credentialIds: [K1.credentialId] })
    expect(w.reads).toEqual([])
    expect(await withCredentials(c, a, k1!, { chainId: 8453, safe: w.address })).toMatchObject({ credentialIds: [K1.credentialId, K2.credentialId] })
  })

  test('flag off: as before, but for what the home holds, which two providers say', async () => {
    const w = await open([K2.proxy, SHARED], {})
    const p = await w.post('/guardian/remote/prepare', {}, { hint: K2.credentialId })
    expect([p.status, 'credentialIds' in p.body, w.reads]).toEqual([200, false, ['base-rpc1.test eth_call', 'base-rpc2.test eth_call']])
    expect((await w.post('/guardian/remote', { signature: `0x${'ab'.repeat(65)}`, credentialId: K2.credentialId })).status).toBe(200)
    expect(posts(w).map((x) => 'approver' in x.ctx)).toEqual([false, false])
  })
})

// Every route of an account that prepares or sends an owner approval, driven with an account whose creation passkey is
// gone: K2 is the only passkey that can approve. One that still speaks for the creation passkey alone fails here, and so
// does a new route that is not in this list.
describe('every route that asks for or sends an owner approval takes any passkey of the account', () => {
  type Drive = (w: W, hint: string) => Promise<unknown>
  const offered = (w: W) => (w.flag('guardian_recovery'), w.flag('recovery_alert_banner'))
  const withFile = (w: W) => w.h.db.raw.query('UPDATE accounts SET guardian = ?').run(FILE)
  const named = { credentialId: K2.credentialId, prepareId: 'p', authenticatorData: 'a', clientDataJSON: 'c', signature: 's' }
  /** The address `challenge` names proves itself, as the app does before a prepare. */
  const proven = async (w: W, at: string, kind: string) => {
    const c = (await w.post(`${at}/challenge`, { address: WALLET, kind })).body as { nonce: string; message: string }
    return { nonce: c.nonce, proof: { kind, address: WALLET, message: c.message, signature: await signer.signMessage({ message: c.message }) } }
  }
  /** Base took a wallet that Ethereum does not have yet. */
  const behind = (w: W) => {
    walletBackup(w)
    w.chain[1] = { owners: [K2.proxy], nonce: 0n }
  }
  /** An account that may choose `70 / 30`, and an operator that prepares it (strategy-move.test.ts has the rest). */
  const choosing = (w: W) => {
    w.flag('strategies')
    w.enabled([])
    w.answer((c) => (c.path === '/funding' ? { status: 200, body: { approval: { policyId: 'conservador-live-v8' } } } : c.path === '/strategy-move/prepare' ? { status: 200, body: preparedMove(w.address, w.now()) } : null))
    return { policyId: 'conservador-live-v9' }
  }
  const both2 = (path: string): Record<string, Drive> => ({ [`${path}/prepare`]: (w, hint) => w.post(`${path}/prepare`, { to: TO, amountUsdc: '1' }, { hint }), [path]: (w) => w.post(path, named) })
  const APPROVALS: Record<string, Drive> = {
    ...Object.assign({}, ...['/activate', '/transfer', '/stop', '/renew', '/bridge-out', '/eth-convert', '/migrate-v4', '/ethereum-sibling', '/return-home', '/monad-sell', '/guardian/cancel', '/guardian/close'].map(both2)),
    '/backup-owner/prepare': async (w, hint) => {
      w.h.db.raw.query('UPDATE account_owner_sets SET owners_json = ?').run(JSON.stringify([K2.proxy]))
      w.chain[8453] = { owners: [K2.proxy], nonce: 3n }
      return w.post('/backup-owner/prepare', await proven(w, '/backup-owner', 'wallet'), { hint })
    },
    '/backup-owner': (w) => w.post('/backup-owner', named),
    '/backup-owner/follow': (w, hint) => (behind(w), w.post('/backup-owner/follow', { chainId: 1 }, { hint })),
    '/backup-owner/follow/submit': async (w, hint) => {
      behind(w)
      const f = await w.post('/backup-owner/follow', { chainId: 1 }, { hint })
      return w.post('/backup-owner/follow/submit', { chainId: 1, ...approval(K2, f.body.prepared as object) })
    },
    '/signers/remove/prepare': (w, hint) => w.post('/signers/remove/prepare', { owner: WALLET }, { hint }),
    '/signers/remove': async (w, hint) => {
      const p = await w.post('/signers/remove/prepare', { owner: WALLET }, { hint })
      return w.post('/signers/remove', approval(K2, p.body))
    },
    '/guardian/prepare': async (w, hint) => (offered(w), w.post('/guardian/prepare', await proven(w, '/guardian', 'recovery-file'), { hint })),
    '/guardian/safe/prepare': (w, hint) => (offered(w), w.post('/guardian/safe/prepare', { address: FILE }, { hint })),
    '/guardian': (w) => (offered(w), w.post('/guardian', named)),
    '/guardian/remote/prepare': (w, hint) => (withFile(w), w.post('/guardian/remote/prepare', {}, { hint })),
    '/guardian/remote': (w) => (withFile(w), w.post('/guardian/remote', { signature: `0x${'ab'.repeat(65)}`, credentialId: K2.credentialId })),
    '/guardian/remove/prepare': (w, hint) => (walletBackup(w), w.post('/guardian/remove/prepare', { guardian: FILE }, { hint })),
    '/guardian/remove': (w) => w.post('/guardian/remove', named),
    '/strategy-move/prepare': (w, hint) => w.post('/strategy-move/prepare', choosing(w), { hint }),
    '/strategy-move': async (w, hint) => {
      const p = await w.post('/strategy-move/prepare', choosing(w), { hint })
      return w.post('/strategy-move', { ...approval(K2, p.body), strategyMove: p.body.strategyMove })
    },
  }
  /** No owner approval: what is asked or sent there, instead. */
  const NONE: Record<string, string> = {
    '/backup-owner/challenge': 'a nonce for the new owner to sign',
    '/guardian/challenge': 'a nonce for the recovery file to sign',
    '/second-passkey': 'the credential id of a passkey that is an owner already',
    '/passkey-backup': 'a tick in the panel',
    '/strategy/challenge': 'what an owner passkey signs to choose a strategy: no operator is sent it (strategy-choice.test.ts)',
    '/strategy': 'that choice, checked by the Worker for any passkey of the account (strategy-choice.test.ts)',
    '/strategy/keep': 'the answer to a notice',
  }
  const owned = '/api/accounts/:accountKey'

  test('the list is the routes the app has', () => {
    const routes = world().h.app.routes.filter((r) => !['GET', 'ALL'].includes(r.method) && r.path.startsWith(`${owned}/`)).map((r) => r.path.slice(owned.length))
    expect([...new Set(routes)].sort()).toEqual([...Object.keys(APPROVALS), ...Object.keys(NONE)].sort())
  })

  for (const [path, drive] of Object.entries(APPROVALS))
    test(path, async () => {
      const w = await both({ live: true, any: true, owners: [WALLET, K2.proxy] })
      await drive(w, K2.credentialId)
      const sent = posts(w).at(-1)
      expect([sent?.path.endsWith('/prepare'), sent?.ctx.approver]).toEqual([path.endsWith('/prepare') || path === '/backup-owner/follow', key(K2)])
    })
})
