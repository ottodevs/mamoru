// The runtime code of the recovery module (Candide SocialRecoveryModule 0.0.1), as eth_getCode answers it on Base, Ethereum
// and Monad (read 29 Dec 2026): `code.hex` is the 7-day deployment. The 14-day one is the same code with another word in its
// one immutable. For the fake nodes of tests: `readRecoveryWait` (@mamoru/account/guardian) accepts only the pinned code.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAddressEqual, numberToHex, type Address, type Hex } from 'viem'

export const RECOVERY_MODULE_7_DAYS: Address = '0x088f6cfD8BB1dDb1BB069CCb3fc1A98927D233f2'
export const RECOVERY_MODULE_14_DAYS: Address = '0x9BacD92F4687Db306D7ded5d4513a51EA05df25b'

const DAY = 86_400
const word = (seconds: number) => numberToHex(seconds, { size: 32 }).slice(2)
const sevenDays = readFileSync(join(import.meta.dir, 'code.hex'), 'utf8').trim() as Hex

/** The code at `address` when it is one of the deployments; undefined otherwise. */
export function recoveryModuleCode(address: Address): Hex | undefined {
  if (isAddressEqual(address, RECOVERY_MODULE_7_DAYS)) return sevenDays
  if (isAddressEqual(address, RECOVERY_MODULE_14_DAYS)) return sevenDays.replace(word(7 * DAY), word(14 * DAY)) as Hex
  return undefined
}
