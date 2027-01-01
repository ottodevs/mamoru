import { describe, expect, test } from 'bun:test'
import type { OwnerTxToSign } from '@mamoru/domain'
import { TO, ctx, quiet, sign, world } from './owner-world.ts'

// otto/mamoru#680: an app that lost the answer to a signed approval knows its own operation by the approval it came from.
type World = ReturnType<typeof world>
const rows = (op: World['op']) => op.ops(ctx, null).ops
const send = (w: World, kind: 'activate' | 'transfer' | 'stop', tx: OwnerTxToSign) => quiet(() => w.op.submit(ctx, kind, sign(tx)))
const row = (op: World['op'], prepareId: string) => rows(op).find((o) => o.prepareId === prepareId)

describe("an owner's operation names the approval it came from", () => {
  test('each kind, also once it is settled; the next one has its own', async () => {
    const w = world(10_000_000n)
    const start = await w.op.prepareActivate(ctx)
    expect(rows(w.op)).toEqual([])
    await send(w, 'activate', start)
    const first = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await send(w, 'transfer', first)
    const second = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await send(w, 'transfer', second)
    const stop = await w.op.prepareStop(ctx)
    await send(w, 'stop', stop)
    expect(rows(w.op).map((o) => [o.kind, o.prepareId])).toEqual([
      ['activate', start.prepareId],
      ['transfer', first.prepareId],
      ['transfer', second.prepareId],
      ['exit', stop.prepareId],
    ])
    expect(rows(w.op).slice(1).map((o) => o.state)).toEqual(['confirmed', 'confirmed', 'confirmed'])
    expect(new Set([start, first, second, stop].map((t) => t.prepareId)).size).toBe(4)
  })

  test('it is there before anything is sent: an approval that is still on its way is found too', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const tx = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    let atSend: unknown = null
    w.knobs.onExec = () => void (atSend = row(w.op, tx.prepareId)?.state)
    await send(w, 'transfer', tx)
    expect(atSend).toBeDefined()
    expect(['proposed', 'submitted']).toContain(atSend as string)
  })

  test('one that failed has it as well', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const tx = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    w.knobs.execOk = false
    await send(w, 'transfer', tx)
    expect(rows(w.op).every((o) => o.prepareId === tx.prepareId)).toBe(true)
    expect(rows(w.op)).toHaveLength(1)
  })

  test('a Start that waits armed has it, before and after a restart', async () => {
    const w = world(0n)
    const tx = await w.op.prepareActivate(ctx)
    await send(w, 'activate', tx)
    expect(row(w.op, tx.prepareId)).toMatchObject({ kind: 'activate', code: 'ARMED' })
    expect(row(w.restart().op, tx.prepareId)).toMatchObject({ kind: 'activate', code: 'ARMED' })
  })

  test('kept after a restart', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const tx = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await send(w, 'transfer', tx)
    expect(rows(w.restart().op)).toEqual(rows(w.op))
    expect(row(w.restart().op, tx.prepareId)).toMatchObject({ kind: 'transfer', amountUsdc: '1000000' })
  })

  test('a refused one writes no row, and a row from before the field has none', async () => {
    const w = world(10_000_000n)
    w.chain.deployed = true
    const tx = (await w.op.prepareTransfer(ctx, { to: TO, amountUsdc: '1000000' })).ownerTx
    await expect(w.op.submit(ctx, 'transfer', { ...sign(tx), signature: 'AA' })).rejects.toMatchObject({ status: 400 })
    expect(rows(w.op)).toEqual([])
    await send(w, 'transfer', tx)
    const old = w.state.accounts.k!.ops[0]!
    delete old.prepareId
    expect('prepareId' in rows(w.restart().op)[0]!).toBe(false)
    expect('prepareId' in rows(w.op)[0]!).toBe(false)
  })
})
