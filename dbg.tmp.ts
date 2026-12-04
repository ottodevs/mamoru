import { address, baseRegistry, monadRegistry } from '@mamoru/registry'
import { accountSetup } from './packages/account/recovery/index.ts'
import { createProxyCall, webAuthnSigner } from './packages/account/safe/index.ts'
const reg = process.argv[2] === 'monad' ? monadRegistry : baseRegistry
const SIGNER = address('SafeWebAuthnSharedSigner', reg)
const s = accountSetup([SIGNER], 0x512dn, webAuthnSigner(0x984225585d2285c138033d6140e3cef8b91859704e53c313f8b636ba4f967649n, 0x9734144f46fd19a767a545287c4396b97b69dd38faaea8981adc1a4fed9b401en, reg), reg, [], '0x1111111111111111111111111111111111111111')
const c = createProxyCall(s, reg)
console.log(c.to, c.data)
