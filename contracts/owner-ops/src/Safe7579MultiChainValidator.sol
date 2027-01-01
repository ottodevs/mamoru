// SPDX-License-Identifier: LGPL-3.0-only
pragma solidity 0.8.28;

/// ERC-4337 v0.7.
struct PackedUserOperation {
    address sender;
    uint256 nonce;
    bytes initCode;
    bytes callData;
    bytes32 accountGasLimits;
    uint256 preVerificationGas;
    bytes32 gasFees;
    bytes paymasterAndData;
    bytes signature;
}

interface ISafeOwnerCheck {
    function getThreshold() external view returns (uint256);
    function checkSignatures(bytes32 dataHash, bytes memory data, bytes memory signatures) external view;
}

interface IModuleHost {
    function isModuleInstalled(uint256 moduleType, address module, bytes calldata context) external view returns (bool);
}

/**
 * @title Safe7579MultiChainValidator (otto/mamoru#598, spec 017). Not deployed, not audited.
 * @notice One approval of a Safe's owners for one user operation on each of several chains. An ERC-7579 validator for a
 * Safe that runs the Safe7579 adapter, so it sits beside the account's other validators (sessions) and needs no change
 * of fallback handler.
 *
 * The signature check is Candide's, from Safe4337MultiChainSignatureModule (LGPL-3.0-only, commit 81b732f, audited by
 * Nethermind, NM-0874): the owners sign the root of a Merkle tree of operations under an EIP-712 domain that has no
 * chain id, and the Safe checks that signature against its own owners and threshold with `checkSignatures`. What changes:
 *  - It is a validator, not a module and fallback handler. Safe7579 executes, pays the prefund and keeps ERC-1271.
 *  - A leaf is the EntryPoint's `userOpHash`, which covers the account, the nonce, the calls, the gas, the paymaster, the
 *    EntryPoint and the chain id, hashed with the account's epoch on that chain. Candide builds its own struct of the
 *    same fields and has no epoch.
 *  - The time window is signed once, beside the root, and is at most one day wide. Candide signs it in every leaf and
 *    accepts "forever".
 *  - The root is computed from the leaf and the proof, never read from the signature.
 *  - Every malformed signature fails validation without a revert, and the Safe signature bytes have one layout only.
 *
 * It holds no owner and no list of keys: an owner the Safe removes cannot approve here any more, and one it adds can. Its
 * only storage is, per account, an epoch and how many times the account called `revokeAll`.
 *
 * How an approval ends. One signature covers up to 1,024 leaves, its window may start at any date, and the owner may not
 * see either. So nothing here counts on the nonce alone to end an approval: it moves by one, and a tree can hold an
 * operation for every next nonce. What ends it is the epoch:
 *  - Each operation that passes validation replaces the epoch with a hash of its own signature. A tree cannot hold a leaf
 *    for the epoch its own signature makes, so an approval runs at most one operation per chain, and what is left of it
 *    there, and of every approval signed before it, is void. This happens in validation: in the same bundle too, and also
 *    when the operation then fails.
 *  - `revokeAll` does the same for an account that changes by another path (a Safe transaction).
 * Until one of the two happens on a chain, an approval is good there for its whole window. Installing or uninstalling
 * this module changes no epoch: an account that installs it calls `revokeAll` in the same transaction.
 *
 * The exception is an approval signed when the next epoch is already known: by someone who holds the signature of the
 * operation that will make it, or who knows the block before a `revokeAll`. Its tree can name that epoch. It outlives that
 * operation or `revokeAll`, and ends with the one after.
 *
 * The epoch is read in validation, and the EntryPoint validates a whole bundle before it runs any of it. So an operation
 * that is already validated still runs after a `revokeAll` earlier in the same bundle, and anyone can build that bundle
 * from public bytes. `requireNotRevoked` closes this: the first call of every operation under an approval MUST be
 * `requireNotRevoked(revocationsOf(account))`, with the count read when the tree is built, in a batch that reverts whole.
 * It protects the operations an honest client builds. Nothing here refuses one that leaves the call out.
 *
 * The client that builds the tree MUST rebuild and check every leaf before it asks for the signature: a chain sees only
 * its own leaf (Candide's known issue K-02). It reads `epochOf` again for every tree and never computes it: whoever sends
 * an operation can encode its signature another way, and so changes the epoch it makes.
 */
contract Safe7579MultiChainValidator {
    uint256 public constant MAX_DEPTH = 10;
    uint256 public constant MAX_WINDOW = 1 days;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,address verifyingContract)");
    bytes32 private constant LEAF_TYPEHASH = keccak256("MultiChainOperation(bytes32 userOpHash,bytes32 epoch)");
    bytes32 private constant APPROVAL_TYPEHASH =
        keccak256("MultiChainApproval(bytes32 merkleTreeRoot,uint48 validAfter,uint48 validUntil)");

    uint256 private constant SIG_VALIDATION_FAILED = 1;
    uint256 private constant MODULE_TYPE_VALIDATOR = 1;
    /// uint8 depth, uint48 validAfter, uint48 validUntil
    uint256 private constant HEAD = 13;

    /// What the next approval of an account on this chain must name. 0 until its first operation or `revokeAll`.
    mapping(address account => bytes32 epoch) public epochOf;
    /// How many times an account called `revokeAll` on this chain. Operations do not change it.
    mapping(address account => uint256 count) public revocationsOf;

    event ApprovalsRevoked(address indexed account, uint256 revocations, bytes32 epoch);

    error Revoked(uint256 expected, uint256 revocations);

    // ------------------------------------------------------------ ERC-7579 module

    /// Nothing to install: the owners are the Safe's. No epoch is set here: this also runs while an account is created,
    /// where the values `revokeAll` reads are banned (ERC-7562, OP-011) and an approval could not name them.
    function onInstall(bytes calldata) external {}

    function onUninstall(bytes calldata) external {}

    function isModuleType(uint256 moduleType) external pure returns (bool) {
        return moduleType == MODULE_TYPE_VALIDATOR;
    }

    function isInitialized(address account) external view returns (bool) {
        return IModuleHost(account).isModuleInstalled(MODULE_TYPE_VALIDATOR, address(this), "");
    }

    /// Never a message signer: an approval is good for the operations in its tree and for nothing else.
    function isValidSignatureWithSender(address, bytes32, bytes calldata) external pure returns (bytes4) {
        return 0xffffffff;
    }

    // ------------------------------------------------------------ revocation

    /**
     * The calling account voids every approval signed for it on this chain, whatever its nonce or its window. For the
     * transactions that do not come through an approval: an owner change, a Stop, installing this module.
     *
     * The new epoch can be computed once the block before this one is known. An approval signed after that could name it,
     * and then lives until the next operation or `revokeAll`.
     */
    function revokeAll() external {
        bytes32 epoch =
            keccak256(abi.encode(epochOf[msg.sender], blockhash(block.number - 1), block.timestamp, msg.sender));
        epochOf[msg.sender] = epoch;
        emit ApprovalsRevoked(msg.sender, ++revocationsOf[msg.sender], epoch);
    }

    /// The first call of an operation under an approval: it reverts if the account called `revokeAll` after the tree was
    /// built, also when that happened between this operation's validation and now.
    function requireNotRevoked(uint256 expected) external view {
        uint256 revocations = revocationsOf[msg.sender];
        if (revocations != expected) revert Revoked(expected, revocations);
    }

    // ------------------------------------------------------------ validation

    /**
     * @param userOp its signature is `abi.encodePacked(uint8 depth, uint48 validAfter, uint48 validUntil,
     * bytes32[depth] proof, bytes safeSignatures)`, the proof from the leaf up.
     * @param userOpHash the EntryPoint's hash of `userOp`, passed on by Safe7579.
     * @return validationData ERC-4337's packed failure flag, validUntil and validAfter.
     */
    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash) external returns (uint256) {
        bytes calldata sig = userOp.signature;
        // The caller is the account (Safe7579 calls through the Safe), and it is the account of this operation.
        if (userOp.sender != msg.sender || sig.length < HEAD) return SIG_VALIDATION_FAILED;
        // Nonce: validator (160 bits), lane (32), sequence (64). This validator, and lane 0.
        if (userOp.nonce >> 64 != uint256(uint160(address(this))) << 32) return SIG_VALIDATION_FAILED;

        uint256 depth = uint8(sig[0]);
        uint256 proofEnd = HEAD + depth * 32;
        if (depth > MAX_DEPTH || sig.length < proofEnd) return SIG_VALIDATION_FAILED;

        uint48 validAfter = uint48(bytes6(sig[1:7]));
        uint48 validUntil = uint48(bytes6(sig[7:13]));
        // ERC-4337 reads a validUntil of 0 as "forever": it is refused here, like every window over MAX_WINDOW.
        if (validUntil == 0 || validUntil < validAfter || validUntil - validAfter > MAX_WINDOW) {
            return SIG_VALIDATION_FAILED;
        }

        bytes32 epoch = epochOf[msg.sender];
        bytes32 root = operationLeaf(userOpHash, epoch);
        for (uint256 at = HEAD; at < proofEnd; at += 32) {
            root = _hashPair(root, bytes32(sig[at:at + 32]));
        }

        bytes calldata signatures = sig[proofEnd:];
        if (!_oneLayout(signatures, ISafeOwnerCheck(msg.sender).getThreshold())) return SIG_VALIDATION_FAILED;

        bytes memory preimage = approvalPreimage(root, validAfter, validUntil);
        try ISafeOwnerCheck(msg.sender).checkSignatures(keccak256(preimage), preimage, signatures) {
            // Whoever built the tree did not have this signature yet, so no leaf of it names the new epoch.
            epochOf[msg.sender] = keccak256(abi.encodePacked(epoch, sig));
            // The EntryPoint enforces the window: reading the clock in validation is banned (ERC-7562, OP-011).
            return (uint256(validAfter) << 208) | (uint256(validUntil) << 160);
        } catch {
            return SIG_VALIDATION_FAILED;
        }
    }

    // ------------------------------------------------------------ what the owners sign

    /// The same on every chain: no chain id, and one address for one code (CREATE2).
    function domainSeparator() public view returns (bytes32) {
        return
            keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Safe Multichain Approval"), keccak256("1"), address(this)));
    }

    /// A leaf of the tree: one operation on one chain, for the epoch the account has there (`epochOf`).
    function operationLeaf(bytes32 userOpHash, bytes32 epoch) public pure returns (bytes32) {
        return keccak256(abi.encode(LEAF_TYPEHASH, userOpHash, epoch));
    }

    /// The bytes an owner that is a contract (a passkey signer) gets; an owner that is a key signs their hash.
    function approvalPreimage(bytes32 merkleTreeRoot, uint48 validAfter, uint48 validUntil)
        public
        view
        returns (bytes memory)
    {
        bytes32 structHash = keccak256(abi.encode(APPROVAL_TYPEHASH, merkleTreeRoot, validAfter, validUntil));
        return abi.encodePacked(hex"1901", domainSeparator(), structHash);
    }

    function approvalHash(bytes32 merkleTreeRoot, uint48 validAfter, uint48 validUntil)
        external
        view
        returns (bytes32)
    {
        return keccak256(approvalPreimage(merkleTreeRoot, validAfter, validUntil));
    }

    // ------------------------------------------------------------ internals

    /// A node hashes 64 bytes and a leaf 96, so no node passes for a leaf.
    function _hashPair(bytes32 a, bytes32 b) private pure returns (bytes32 out) {
        (a, b) = a < b ? (a, b) : (b, a);
        assembly ("memory-safe") {
            mstore(0x00, a)
            mstore(0x20, b)
            out := keccak256(0x00, 0x40)
        }
    }

    /**
     * One 65-byte slot per required owner, then the contract signatures in the order of their slots, with no byte
     * before, between or after them. A slot is a contract signature (v 0) or a plain one (v 27 or 28): approved hashes
     * (v 1) and eth_sign (v over 30) are not approvals of this kind. The Safe ignores the top 96 bits of a contract
     * signature's owner; here they are zero. Nobody can lengthen the signature to burn gas, except
     * inside a contract signature, whose owner contract reads it (Candide's known issue K-01).
     */
    function _oneLayout(bytes calldata signatures, uint256 threshold) private pure returns (bool) {
        uint256 end = threshold * 65;
        if (signatures.length < end) return false;
        for (uint256 slot; slot < threshold; ++slot) {
            uint8 v = uint8(signatures[slot * 65 + 64]);
            if (v == 0) {
                if (uint256(bytes32(signatures[slot * 65:])) >> 160 != 0) return false;
                if (uint256(bytes32(signatures[slot * 65 + 32:])) != end || signatures.length - end < 32) return false;
                uint256 length = uint256(bytes32(signatures[end:]));
                end += 32;
                if (length > signatures.length - end) return false;
                end += length;
            } else if (v != 27 && v != 28) {
                return false;
            }
        }
        return end == signatures.length;
    }
}
