// The runtime code of Safe 1.4.1's L2 singleton, of its proxy factory and of its CompatibilityFallbackHandler, as eth_getCode answers them on Base,
// Ethereum and Monad (read 29 Dec 2026), and of its proxy. For the fake nodes of tests: `readTeamSafe` (@mamoru/account/team-safe)
// accepts only the pinned code.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Hex } from 'viem'
import { SAFE_PROXY_141_CREATION_CODE } from '@mamoru/account/team-safe'

const read = (name: string) => readFileSync(join(import.meta.dir, name), 'utf8').trim() as Hex
export const SAFE_L2_141_CODE = read('safe-l2.hex')
export const SAFE_FACTORY_141_CODE = read('proxy-factory.hex')
export const COMPAT_HANDLER_141_CODE = read('fallback-handler.hex')

/** 171 bytes of the proxy's creation code, after its constructor's return. */
const at = SAFE_PROXY_141_CREATION_CODE.indexOf('f3fe') + 4
export const SAFE_PROXY_141_CODE = `0x${SAFE_PROXY_141_CREATION_CODE.slice(at, at + 171 * 2)}` as Hex
