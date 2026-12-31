// otto/mamoru#496: a second passkey as an owner of the account's Safe, through SafeWebAuthnSignerProxy.
//
// SafeWebAuthnSharedSigner holds one passkey per Safe (one configuration slot per account: `configure` overwrites it),
// so a second passkey cannot go there. Safe's passkey module has the other form: SafeWebAuthnSignerFactory deploys, for
// one passkey (x, y, verifiers), a tiny SafeWebAuthnSignerProxy whose immutables hold the key and that forwards
// `isValidSignature` to a shared singleton. That proxy's address is the owner the Safe gets.
//
// The proxy address depends only on the factory address, the singleton (created by the factory at nonce 1) and the key:
// the factory sits at the same address on every chain (the same CREATE2 deployment replayed, see
// packages/scenarios/monad/webauthn-factory.ts), so one passkey is the same owner on Base, Monad and Ethereum (#494).
// It is computed here offline, with no RPC, so the Worker can check it.
//
// Being an owner does not need code at the proxy address (addOwnerWithThreshold does not look). Signing does: Safe asks
// the owner contract `isValidSignature`, so on each chain where the second passkey signs, its proxy must have been
// created first (`createSignerCall`, permissionless, idempotent).
//
// The signature bytes are the ones SafeWebAuthnSharedSigner takes, `abi.encode(authenticatorData, clientDataFields, r,
// s)`, wrapped as a Safe contract signature from the proxy address instead of the shared signer. Several owners in one
// signature blob (threshold above 1, or an owner userOp signed by both passkeys) go through `safeSignatures`, which
// sorts by owner and lays the dynamic parts out the way Safe's checkNSignatures reads them.
import { concat, decodeAbiParameters, decodeFunctionResult, encodeFunctionData, getAddress, getContractAddress, hashMessage, hexToBigInt, hexToBytes, isAddressEqual, keccak256, numberToHex, pad, parseAbi, size, toHex, type Hex } from 'viem'
import type { Address } from '@mamoru/domain'
import { address, baseRegistry, isDeployed, type Registry } from '@mamoru/registry'
import { browserOwnerSignature, clientDataFieldsOf, encodeWebAuthnSignature, fromB64url, parseDerSignature, safeContractSignature, verifyOwnerSignature, verifyWebAuthnSignature } from '../live/index.ts'
import { webAuthnSigner, type WebAuthnSigner } from '../safe/index.ts'

/** SafeWebAuthnSignerFactory v0.2.0 (safe-global/safe-modules, passkey). The Base registry pins it at this address. */
export const SIGNER_FACTORY = getAddress('0xF7488fFbe67327ac9f37D5F722d83Fc900852Fbf') as Address
/** Its runtime code hash: the Base registry's pin, and what any other chain must hold at SIGNER_FACTORY. */
export const SIGNER_FACTORY_CODEHASH = '0xbe9db61b4ee533cb4b1136ef244141db4ca3b7867b44d154db9faeb22f39d7bb' as Hex
/** SafeWebAuthnSignerSingleton: `new` in the factory's constructor, so CREATE from the factory at nonce 1. */
export const SIGNER_SINGLETON = getContractAddress({ opcode: 'CREATE', from: SIGNER_FACTORY, nonce: 1n }) as Address

/**
 * `type(SafeWebAuthnSignerProxy).creationCode` of v0.2.0. Taken from the package's build artifact and checked to sit
 * byte for byte inside the factory's creation code (webauthn-factory.test.ts); a fork test checks `getSigner` agrees.
 */
export const SIGNER_PROXY_CREATION_CODE: Hex =
  '0x61010060405234801561001157600080fd5b506040516101ee3803806101ee83398101604081905261003091610058565b6001600160a01b0390931660805260a09190915260c0526001600160b01b031660e0526100bc565b6000806000806080858703121561006e57600080fd5b84516001600160a01b038116811461008557600080fd5b60208601516040870151606088015192965090945092506001600160b01b03811681146100b157600080fd5b939692955090935050565b60805160a05160c05160e05160ff6100ef60003960006008015260006031015260006059015260006080015260ff6000f3fe608060408190527f00000000000000000000000000000000000000000000000000000000000000003660b681018290527f000000000000000000000000000000000000000000000000000000000000000060a082018190527f00000000000000000000000000000000000000000000000000000000000000008285018190527f00000000000000000000000000000000000000000000000000000000000000009490939192600082376000806056360183885af490503d6000803e8060c3573d6000fd5b503d6000f3fea2646970667358221220ddd9bb059ba7a6497d560ca97aadf4dbf0476f578378554a50d41c6bb654beae64736f6c63430008180033'

export const signerFactoryAbi = parseAbi([
  'function SINGLETON() view returns (address)',
  'function getSigner(uint256 x, uint256 y, uint176 verifiers) view returns (address)',
  'function createSigner(uint256 x, uint256 y, uint176 verifiers) returns (address)',
  'function isValidSignatureForSigner(bytes32 message, bytes signature, uint256 x, uint256 y, uint176 verifiers) view returns (bytes4)',
  'event Created(address indexed signer, uint256 x, uint256 y, uint176 verifiers)',
])

/** ERC-1271 `isValidSignature(bytes32,bytes)` magic value. */
export const ERC1271_MAGIC = '0x1626ba7e' as Hex

/**
 * The factory on `registry`'s chain. Where the registry pins it, that pin must be SIGNER_FACTORY (a registry that says
 * otherwise is refused, never followed). Where it is not pinned yet (Monad until the replay), the address is still
 * SIGNER_FACTORY: an address, not a promise that code is there; `signerFactoryDeployed` says whether it is.
 */
export function signerFactory(registry: Registry = baseRegistry): Address {
  if (isDeployed('SafeWebAuthnSignerFactory', registry)) {
    const pinned = address('SafeWebAuthnSignerFactory', registry)
    if (!isAddressEqual(pinned, SIGNER_FACTORY)) throw new Error(`${registry.chain} registry pins SafeWebAuthnSignerFactory at ${pinned}, not ${SIGNER_FACTORY}`)
  }
  return SIGNER_FACTORY
}

/** The registry of this chain says the factory has code there. */
export function signerFactoryDeployed(registry: Registry): boolean {
  return isDeployed('SafeWebAuthnSignerFactory', registry)
}

/** SafeWebAuthnSignerFactory.getSigner, offline: CREATE2 from the factory, salt 0, init code = creation code ++ abi words. */
export function passkeyOwnerAddress(key: WebAuthnSigner): Address {
  if (key.x <= 0n || key.y <= 0n || key.x >> 256n !== 0n || key.y >> 256n !== 0n || key.verifiers >> 176n !== 0n) throw new Error('passkeyOwnerAddress: key out of range')
  const bytecode = concat([SIGNER_PROXY_CREATION_CODE, pad(SIGNER_SINGLETON), numberToHex(key.x, { size: 32 }), numberToHex(key.y, { size: 32 }), numberToHex(key.verifiers, { size: 32 })])
  return getContractAddress({ opcode: 'CREATE2', from: SIGNER_FACTORY, salt: pad('0x00'), bytecode }) as Address
}

/** A second passkey as an owner: its proxy address and the key it holds. */
export type PasskeyOwner = { address: Address; webauthn: WebAuthnSigner }

/**
 * The owner a passkey (x, y) becomes. The verifiers are the account's own (RIP-7212 precompile, the pinned P256Verifier
 * as fallback: the same addresses on Base, Monad and Ethereum), never the caller's, so one passkey maps to one address
 * on every chain.
 */
export function passkeyOwner(x: bigint, y: bigint, registry: Registry = baseRegistry): PasskeyOwner {
  const webauthn = webAuthnSigner(x, y, registry)
  return { address: passkeyOwnerAddress(webauthn), webauthn }
}

/** `createSigner(x, y, verifiers)`: creates the proxy where it has no code, a no-op where it has. Anyone can send it. */
export function createSignerCall(key: WebAuthnSigner, registry: Registry = baseRegistry): { to: Address; data: Hex } {
  return { to: signerFactory(registry), data: encodeFunctionData({ abi: signerFactoryAbi, functionName: 'createSigner', args: [key.x, key.y, key.verifiers] }) }
}

// ---- signatures ---------------------------------------------------------------------------------------------------

export type WebAuthnParts = { authenticatorData: Hex; clientDataFields: string; r: bigint; s: bigint }

/** What a browser returns from navigator.credentials.get, every field base64url (domain OwnerSignature without prepareId). */
export type BrowserAssertion = { authenticatorData: string; clientDataJSON: string; signature: string }

/**
 * The parts of a browser assertion as the WebAuthn verifier reads them, s normalised. With `challenge`, also checks the
 * assertion was made over exactly those bytes.
 */
export function browserWebAuthnParts(sig: BrowserAssertion, challenge?: Hex): WebAuthnParts {
  const authenticatorData = toHex(fromB64url(sig.authenticatorData))
  const clientDataJSON = new TextDecoder('utf-8', { fatal: true }).decode(fromB64url(sig.clientDataJSON))
  const { challenge: signed, fields } = clientDataFieldsOf(clientDataJSON)
  if (challenge && toHex(fromB64url(signed)).toLowerCase() !== challenge.toLowerCase()) throw new Error('assertion challenge is not the expected hash')
  const { r, s } = parseDerSignature(fromB64url(sig.signature))
  return { authenticatorData, clientDataFields: fields, r, s }
}

/** One owner's Safe signature from a passkey: a contract signature (v = 0) from `signer`, the shared signer or a proxy. */
export function passkeySafeSignature(signer: Address, parts: WebAuthnParts): Hex {
  return safeContractSignature(signer, encodeWebAuthnSignature(parts))
}

/** A browser assertion over `hash` as the Safe signature of the second passkey's proxy. */
export function browserPasskeyOwnerSignature(sig: BrowserAssertion, hash: Hex, owner: Pick<PasskeyOwner, 'address'>): Hex {
  return passkeySafeSignature(owner.address, browserWebAuthnParts(sig, hash))
}

/** One owner's share of a Safe signature blob. `ecdsa`: 65 bytes r ++ s ++ v (27/28) over the EIP-712 hash itself. */
export type SignaturePart = { signer: Address; kind: 'contract'; data: Hex } | { signer: Address; kind: 'ecdsa'; signature: Hex }

/**
 * Several owners' signatures as Safe's checkNSignatures reads them: one 65-byte static part per owner, owners strictly
 * ascending (Safe refuses anything else, GS026), then the contract signatures' dynamic data, each as a length word and
 * its bytes, the static part's `s` pointing at it from the start of the blob. Safe checks only the first `threshold`
 * parts, so extra parts are harmless but every part given must belong to an owner for a higher threshold to pass.
 */
export function safeSignatures(parts: readonly SignaturePart[]): Hex {
  if (!parts.length) throw new Error('safeSignatures: no signature')
  const sorted = [...parts].sort((a, b) => (hexToBigInt(a.signer) < hexToBigInt(b.signer) ? -1 : hexToBigInt(a.signer) > hexToBigInt(b.signer) ? 1 : 0))
  for (let i = 1; i < sorted.length; i++) if (isAddressEqual(sorted[i]!.signer, sorted[i - 1]!.signer)) throw new Error('safeSignatures: one signature per owner')
  let offset = 65 * sorted.length
  const statics: Hex[] = []
  const dynamics: Hex[] = []
  for (const p of sorted) {
    if (p.kind === 'ecdsa') {
      if (size(p.signature) !== 65) throw new Error('safeSignatures: an ECDSA signature is 65 bytes')
      const v = hexToBytes(p.signature)[64]!
      if (v !== 27 && v !== 28) throw new Error('safeSignatures: an ECDSA signature over the hash itself has v 27 or 28')
      statics.push(p.signature)
      continue
    }
    statics.push(concat([pad(p.signer, { size: 32 }), numberToHex(offset, { size: 32 }), '0x00']))
    const dyn = concat([numberToHex(size(p.data), { size: 32 }), p.data])
    dynamics.push(dyn)
    offset += size(dyn)
  }
  return concat([...statics, ...dynamics])
}

/** The one contract signature of a blob that holds exactly one (what the relay and the app build). */
export function decodeContractSignature(signature: Hex): { signer: Address; data: Hex } {
  const b = hexToBytes(signature)
  if (b.length < 97) throw new Error('contract signature too short')
  if (hexToBigInt(toHex(b.subarray(0, 12))) !== 0n) throw new Error('contract signature: signer word is not an address')
  if (hexToBigInt(toHex(b.subarray(32, 64))) !== 65n || b[64] !== 0) throw new Error('not one contract signature')
  if (hexToBigInt(toHex(b.subarray(65, 97))) !== BigInt(b.length - 97)) throw new Error('contract signature length mismatch')
  return { signer: getAddress(toHex(b.subarray(12, 32))) as Address, data: toHex(b.subarray(97)) }
}

export function decodeWebAuthnData(data: Hex): WebAuthnParts {
  const [authenticatorData, clientDataFields, r, s] = decodeAbiParameters([{ type: 'bytes' }, { type: 'string' }, { type: 'uint256' }, { type: 'uint256' }], data)
  return { authenticatorData, clientDataFields, r, s }
}

/**
 * Off-chain copy of what the second passkey's proxy checks: the signature is one contract signature from the proxy of
 * (x, y), and (x, y) signed, with user verification, an assertion whose challenge is `hash`. Run it before anything is
 * spent on a signature.
 */
export async function verifyPasskeyOwnerSignature(signature: Hex, hash: Hex, owner: PasskeyOwner): Promise<boolean> {
  try {
    if (!isAddressEqual(passkeyOwnerAddress(owner.webauthn), owner.address)) return false
    const { signer, data } = decodeContractSignature(signature)
    if (!isAddressEqual(signer, owner.address)) return false
    return await verifyWebAuthnSignature(decodeWebAuthnData(data), hash, owner.webauthn)
  } catch {
    return false
  }
}

// ---- the approving signer (otto/mamoru#613, spec 018 RC-01 to RC-05) -------------------------------------------------

/**
 * Who approves on one Safe: the passkey the account was created with, through SafeWebAuthnSharedSigner while the Safe has
 * it, or a passkey (a second one, one a recovery installed, the first one added again) through its own proxy. `address` is
 * the Safe owner that passkey is. It is always made by `approvingSigner` from the key and the Safe's owners on chain,
 * never read from a request.
 */
export type ApprovingSigner = { kind: 'shared' | 'proxy'; address: Address; webauthn: WebAuthnSigner }

/**
 * RC-03: the approving signer of `key` on a Safe with `owners` (read from the chain), for the account created with the
 * passkey `creation`. The creation key (or no key): the shared signer when the Safe has it, otherwise that key's proxy,
 * which is what it is once a recovery replaced it and it was added again. Any other key: always its proxy. Whether the
 * result is an owner is `approves`. `owners` null (not read): the creation key is the shared signer, as it always was.
 */
export function approvingSigner(creation: { x: bigint; y: bigint }, key: { x: bigint; y: bigint } | null | undefined, owners: readonly Address[] | null, registry: Registry = baseRegistry): ApprovingSigner {
  if (key && (key.x !== creation.x || key.y !== creation.y)) return { kind: 'proxy', ...passkeyOwner(key.x, key.y, registry) }
  const shared: ApprovingSigner = { kind: 'shared', address: address('SafeWebAuthnSharedSigner', registry), webauthn: webAuthnSigner(creation.x, creation.y, registry) }
  return !owners || approves(shared, owners) ? shared : { kind: 'proxy', ...passkeyOwner(creation.x, creation.y, registry) }
}

/** The signer's owner is one of `owners` (the Safe's set, read from the chain). */
export function approves(signer: Pick<ApprovingSigner, 'address'>, owners: readonly Address[]): boolean {
  return owners.some((o) => isAddressEqual(o, signer.address))
}

/**
 * A browser assertion over `hash` as the Safe signature of `signer`. For the creation passkey, exactly the bytes
 * `browserOwnerSignature` gives. Throws when the assertion cannot be read or was made over other bytes.
 */
export function approvalSignature(sig: BrowserAssertion, hash: Hex, signer: ApprovingSigner, registry: Registry = baseRegistry): Hex {
  return signer.kind === 'shared' ? browserOwnerSignature(sig, hash, registry) : browserPasskeyOwnerSignature(sig, hash, signer)
}

/** Off-chain copy of the signer's on-chain check: `signature` is this signer's and its key signed `hash`. */
export async function verifyApproval(signature: Hex, hash: Hex, signer: ApprovingSigner, registry: Registry = baseRegistry): Promise<boolean> {
  return signer.kind === 'shared' ? verifyOwnerSignature(signature, hash, signer.webauthn, registry) : verifyPasskeyOwnerSignature(signature, hash, signer)
}

const aggregateAbi = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)'])

/**
 * `calls` as one Multicall3 call, in order, where any of them failing reverts them all, but one that `mayFail`. `results` gives what each returned,
 * and throws unless every other one says that it succeeded.
 */
export function inOneCall(calls: readonly { to: Address; data: Hex; mayFail?: true }[], registry: Registry = baseRegistry): { to: Address; data: Hex; results: (data: Hex | undefined) => Hex[] } {
  return {
    to: address('Multicall3', registry),
    data: encodeFunctionData({ abi: aggregateAbi, functionName: 'aggregate3', args: [calls.map((c) => ({ target: c.to, allowFailure: !!c.mayFail, callData: c.data }))] }),
    results: (data) => {
      const said = decodeFunctionResult({ abi: aggregateAbi, functionName: 'aggregate3', data: data ?? '0x' })
      if (said.length !== calls.length || said.some((r, i) => !r.success && !calls[i]!.mayFail)) throw new Error('inOneCall: a call inside it failed')
      return said.map((r) => r.returnData)
    },
  }
}

/**
 * `call` right after `createSigner` for the signer's proxy, as one Multicall3 call where either failing reverts both: what
 * an approval by a passkey whose proxy has no code yet does, simulated before anything is sent. `result` gives what `call`
 * returned, and throws unless both say they succeeded. Multicall3 reports success for a call to an address with no code, so a missing factory does not show here:
 * its code is checked on its own first (the operator's approver.ts).
 */
export function afterCreateSigner(signer: ApprovingSigner, call: { to: Address; data: Hex }, registry: Registry = baseRegistry): { to: Address; data: Hex; result: (data: Hex | undefined) => Hex } {
  const { to, data, results } = inOneCall([createSignerCall(signer.webauthn, registry), call], registry)
  return { to, data, result: (answer) => results(answer)[1]! }
}

// ---- proof of possession (#493 backup proof, passkey kind) ----------------------------------------------------------

/**
 * The WebAuthn challenge of a passkey backup's proof: the EIP-191 hash of the challenge text, the same hash a wallet
 * signs with personal_sign. It is also what the proxy's ERC-1271 `isValidSignature(hash, data)` takes, so the proof can
 * be checked on chain (`isValidSignatureForSigner`) before the proxy exists.
 */
export function passkeyProofChallenge(message: string): Hex {
  return hashMessage(message)
}

/** A passkey backup's proof: the proxy address, the key behind it, and the WebAuthn data over passkeyProofChallenge(message). */
export type PasskeyProof = { address: Address; message: string; signature: Hex; passkey: { x: Hex; y: Hex } }

/** Parses the key of a passkey proof: two 32-byte hex words. */
export function proofKey(p: { x?: unknown; y?: unknown } | undefined): { x: bigint; y: bigint } | null {
  const word = (v: unknown) => (typeof v === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? BigInt(v) : null)
  const x = word(p?.x)
  const y = word(p?.y)
  return x && y ? { x, y } : null
}

/** The proof's address is the proxy of its key (with the account's verifiers) and the key signed the challenge text. */
export async function verifyPasskeyProof(proof: PasskeyProof, registry: Registry = baseRegistry): Promise<boolean> {
  const key = proofKey(proof.passkey)
  if (!key) return false
  let owner: PasskeyOwner
  try {
    owner = passkeyOwner(key.x, key.y, registry)
  } catch {
    return false
  }
  if (!isAddressEqual(owner.address, proof.address)) return false
  try {
    return await verifyWebAuthnSignature(decodeWebAuthnData(proof.signature), passkeyProofChallenge(proof.message), owner.webauthn)
  } catch {
    return false
  }
}

/** keccak256 of the proxy creation code: what a pinned copy is compared with. */
export const SIGNER_PROXY_CREATION_CODEHASH = keccak256(SIGNER_PROXY_CREATION_CODE)
