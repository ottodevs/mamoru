import { AsyncLocalStorage } from 'node:async_hooks'
import { expect, test } from 'bun:test'
import { httpClient } from '../../src/web/api/client.ts'
import { guardianStatus, sendGuardianSetup } from '../../src/web/lib/guardian.ts'
import { notOurs, ownCall } from '../own-call.ts'

// The tests that count the client's calls leave out those to an absolute address (own-call.ts). So the client must ask none.
// Its calls are told apart here by where they come from, whatever their address: the timers of other files are not in `asked`.
test('the client asks for relative paths only, whatever it is asked', async () => {
  const from = new AsyncLocalStorage<string[]>()
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string | URL | Request) => {
    const asked = from.getStore()
    if (!asked) return notOurs(url)
    asked.push(url instanceof Request ? url.url : String(url))
    return Response.json({})
  }) as typeof fetch
  const all = { ...httpClient, guardianStatusOfThePanel: guardianStatus, sendGuardianSetup } as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>
  try {
    for (const [name, ask] of Object.entries(all)) {
      const asked: string[] = []
      // A signed action does not take this answer for its own.
      await from.run(asked, () => ask(...(name === 'guardianStatusOfThePanel' ? ['own-call'] : ['own-call', {}]))).catch((e: unknown) => expect(e).toMatchObject({ code: 'SEND_UNKNOWN' }))
      // The recovery screens' client is only loaded: its paths are in guardian-recovery.test.ts.
      expect([name, asked.length]).toEqual([name, name === 'recovery' ? 0 : 1])
      for (const url of asked) expect([name, ownCall(url), new URL(url, 'https://own.test').origin]).toEqual([name, true, 'https://own.test'])
    }
  } finally {
    globalThis.fetch = real
  }
})
