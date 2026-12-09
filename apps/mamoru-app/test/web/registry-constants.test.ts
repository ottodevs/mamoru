import { describe, expect, test } from 'bun:test'
import base from '@mamoru/registry/base.json'
import monad from '@mamoru/registry/monad.json'
import { BASE_SLEEVE, MONAD_SLEEVE } from '../../src/web/lib/chain.tsx'
import { TOKEN_DECIMALS } from '../../src/web/lib/format.ts'

// otto/mamoru#595: lib/chain.tsx and lib/format.ts write out what they used to read from the registries; they stay equal.
const usdcOf = (r: { entries: { name: string; address: string }[] }) => r.entries.find((e) => e.name === 'USDC')?.address

describe('sleeve chains', () => {
  test('the USDC contracts are the pinned registries\' USDC entries', () => {
    expect(BASE_SLEEVE.usdc).toBe(usdcOf(base) as string)
    expect(MONAD_SLEEVE.usdc).toBe(usdcOf(monad) as string)
  })
  test('the token decimals are the pinned registries\' token entries, plus native ETH', () => {
    const fromRegistries: Record<string, number> = { ETH: 18 }
    for (const r of [monad, base] as { entries: { name: string; kind: string; decimals?: number }[] }[])
      for (const e of r.entries) if (e.kind === 'token' && typeof e.decimals === 'number') fromRegistries[e.name] = e.decimals
    expect({ ...TOKEN_DECIMALS }).toEqual(fromRegistries)
  })
})
