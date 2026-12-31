// otto/mamoru#613 (spec 018 RC-01 to RC-06): who may approve for an account, asked of the chain.
//
// A request names at most a key (AccountContext.approver, set by the Worker). The owner that key is comes from the key and
// from the owners the Safe has on this chain now (`approvingSigner`: the shared signer for the passkey the account was
// created with while the Safe has it, a passkey's own proxy otherwise), and it approves only while the Safe has that
// owner. Every owner operation (operator.ts, backup-owner.ts, guardian.ts, bridge-out.ts) asks `resolveApprover`, at the
// prepare, before the owner sees a prompt, and again at the submit and right before a send.
//
// A proxy signs only where it has code. Where it has none the relayer creates it (`createSigner`, permissionless, once per
// passkey and chain) before the owner's transaction; where the factory itself has no code nothing can be approved. The
// factory's code is read on its own each time: a call to an address with no code succeeds, sent or through Multicall3, so
// neither a simulation nor a receipt of createSigner says that it is there.
import { decodeFunctionResult, isAddressEqual, keccak256, type Hex, type PublicClient } from 'viem'
import type { Address } from '@mamoru/domain'
import { safeAbi, type Registry } from '@mamoru/registry'
import { approves, approvingSigner, createSignerCall, inOneCall, SIGNER_FACTORY, SIGNER_FACTORY_CODEHASH, type ApprovingSigner } from '@mamoru/account/passkey-owner'

/** Gas of one createSigner, for what is reserved before it is sent (113,608 measured on a Base fork, approving-signer-fork.test.ts). */
export const SIGNER_CREATE_GAS = 250_000n

export type ApproverRefusal = { status: number; code: 'SIGNER_NOT_OWNER' | 'SIGNER_FACTORY_MISSING' | 'OWNER_CHECK_UNAVAILABLE'; message: string }
/** Who approves on this Safe now. `create`: the same signer when its proxy has no code here yet and the factory can create it. */
export type Approver = { signer: ApprovingSigner; create: ApprovingSigner | null }
export type ApproverCheck = { refusal: ApproverRefusal } | ({ refusal: null } & Approver)
type Key = { x: bigint; y: bigint }

type ChainReads = Pick<PublicClient, 'getCode' | 'readContract'>

export const NOT_OWNER: ApproverRefusal = { status: 409, code: 'SIGNER_NOT_OWNER', message: 'this passkey is not an owner of your account on this network: nothing was sent, approve with one that is' }
const NO_FACTORY: ApproverRefusal = { status: 409, code: 'SIGNER_FACTORY_MISSING', message: 'this passkey cannot approve on this network yet: nothing was sent, approve with another signer of your account' }
export const UNREAD: ApproverRefusal = { status: 503, code: 'OWNER_CHECK_UNAVAILABLE', message: 'who can approve for your account could not be read just now: nothing was sent, try again in a minute' }

const hasCode = (code: Hex | undefined): code is Hex => !!code && code !== '0x'

/** The Safe's owners now. One not deployed yet has the set its address commits to (`creation`). Null: not read. */
export async function ownersNow(client: ChainReads, safe: Address, creation: readonly Address[]): Promise<readonly Address[] | null> {
  try {
    if (!hasCode(await client.getCode({ address: safe }))) return creation
    return (await client.readContract({ address: safe, abi: safeAbi, functionName: 'getOwners' })) as readonly Address[]
  } catch {
    return null
  }
}

/**
 * Who approves on a Safe whose owners are `owners` (null: not read), for the account created with `creation`. `key`: the
 * passkey that approves; undefined where the account may approve with the creation passkey only (the flag
 * approve_any_passkey off): the shared signer then, with nothing read, as it always was. With a key, an unread set refuses
 * every one, the creation key too (fail closed, retryable): which owner it is depends on that set, so a failed read must
 * never pass for "not an owner", nor for "the shared signer".
 */
export async function resolveApprover(client: ChainReads, creation: Key, key: Key | undefined, owners: readonly Address[] | null, registry: Registry): Promise<ApproverCheck> {
  if (!key) return { refusal: null, signer: approvingSigner(creation, null, null, registry), create: null }
  if (!owners) return { refusal: UNREAD }
  const signer = approvingSigner(creation, key, owners, registry)
  if (!approves(signer, owners)) return { refusal: NOT_OWNER }
  if (signer.kind === 'shared') return { refusal: null, signer, create: null }
  try {
    if (hasCode(await client.getCode({ address: signer.address }))) return { refusal: null, signer, create: null }
    const factory = await client.getCode({ address: SIGNER_FACTORY })
    // Read here, not from the registry: Ethereum has the factory without a pin and Monad may get it without a release.
    if (!hasCode(factory) || keccak256(factory) !== SIGNER_FACTORY_CODEHASH) return { refusal: NO_FACTORY }
    return { refusal: null, signer, create: signer }
  } catch {
    return { refusal: UNREAD }
  }
}

/** Whether a new passkey can become a signer on this chain: the factory of their proxies is there, with the code it should have. Throws when not read. */
export async function signerFactoryReady(client: Pick<PublicClient, 'getCode'>): Promise<boolean> {
  const code = await client.getCode({ address: SIGNER_FACTORY })
  return hasCode(code) && keccak256(code) === SIGNER_FACTORY_CODEHASH
}

/** The createSigner transaction of a signer to be created. Its target is the address whose code `resolveApprover` checked, or nothing is sent. */
export function createSignerTx(signer: ApprovingSigner, registry: Registry): { to: Address; data: Hex } {
  const call = createSignerCall(signer.webauthn, registry)
  if (!isAddressEqual(call.to, SIGNER_FACTORY)) throw new Error(`createSigner would go to ${call.to}, not to the passkey factory`)
  return call
}

/** How often, and how many times, a proxy just created is looked for: about one block on Ethereum, five seconds elsewhere. */
const SEEN_TRIES = 10
const SEEN_MS = (registry: Registry) => (registry.chainId === 1 ? 1_500 : 500)

/**
 * After a createSigner receipt, before the owner's transaction is simulated or sent: true once `client` shows the proxy's
 * code. A load-balanced provider can answer from a node a block behind, where a good approval would be refused. False when
 * it never does within the bound: the caller sends nothing more, and the next try finds the proxy there.
 */
export async function signerSeen(client: Pick<PublicClient, 'getCode'>, signer: ApprovingSigner, registry: Registry, sleep: (ms: number) => Promise<unknown> = Bun.sleep): Promise<boolean> {
  for (let i = 0; i < SEEN_TRIES; i++) {
    if (i) await sleep(SEEN_MS(registry))
    if (hasCode(await client.getCode({ address: signer.address }).catch(() => undefined))) return true
  }
  return false
}

/**
 * execTransaction from the relayer as an eth_call: `to`/`data` to ask, and what the answer says. With `create`, the signer's
 * proxy is created first inside the same call, so a whole approval is simulated before anything is paid. `before`: what runs right before
 * it in the same transaction, which goes on when that call fails: what the Safe runs then says if there is still something to do. With no
 * `create`, `to`/`data` are then what the relayer sends.
 */
export function execCall(safe: Address, data: Hex, create: ApprovingSigner | null, registry: Registry, before?: { to: Address; data: Hex }): { to: Address; data: Hex; ok: (answer: Hex | undefined) => boolean } {
  const calls = [...(create ? [createSignerCall(create.webauthn, registry)] : []), ...(before ? [{ ...before, mayFail: true as const }] : []), { to: safe, data }]
  const wrapped = calls.length > 1 ? inOneCall(calls, registry) : null
  return {
    to: wrapped?.to ?? safe,
    data: wrapped?.data ?? data,
    ok: (answer) => {
      try {
        const own = wrapped ? wrapped.results(answer).at(-1) : answer
        return !!own && decodeFunctionResult({ abi: safeAbi, functionName: 'execTransaction', data: own }) === true
      } catch {
        return false
      }
    },
  }
}
