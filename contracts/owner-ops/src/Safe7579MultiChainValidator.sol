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
 *    EntryPoint and the chain id. Candide builds its own struct of the same fields.
 *  - The time window is signed once, beside the root, and is at most one day wide. Candide signs it in every leaf and
 *    accepts "forever".
 *  - The root is computed from the leaf and the proof, never read from the signature.
 *  - Every malformed signature fails validation without a revert, and the Safe signature bytes have one layout only.
 *
 * It holds no storage, no owner and no list of keys: an owner the Safe removes cannot approve here any more, and one it
 * adds can. Replay is the EntryPoint's nonce. Only lane 0 of this validator is accepted, so an account's approvals run in
 * one order: an approval is void once another with its nonce lands, or once the Safe calls `incrementNonce`.
 *
 * The client that builds the tree MUST rebuild and check every leaf before it asks for the signature: a chain sees only
 * its own leaf (Candide's known issue K-02).
 */
contract Safe7579MultiChainValidator {
    uint256 public constant MAX_DEPTH = 10;
    uint256 public constant MAX_WINDOW = 1 days;

    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,address verifyingContract)");
    bytes32 private constant APPROVAL_TYPEHASH =
        keccak256("MultiChainApproval(bytes32 merkleTreeRoot,uint48 validAfter,uint48 validUntil)");

    uint256 private constant SIG_VALIDATION_FAILED = 1;
    uint256 private constant MODULE_TYPE_VALIDATOR = 1;
    /// uint8 depth, uint48 validAfter, uint48 validUntil
    uint256 private constant HEAD = 13;

    // ------------------------------------------------------------ ERC-7579 module

    /// Nothing to install: the owners are the Safe's.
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

    // ------------------------------------------------------------ validation

    /**
     * @param userOp its signature is `abi.encodePacked(uint8 depth, uint48 validAfter, uint48 validUntil,
     * bytes32[depth] proof, bytes safeSignatures)`, the proof from the leaf up.
     * @param userOpHash the EntryPoint's hash of `userOp`, passed on by Safe7579.
     * @return validationData ERC-4337's packed failure flag, validUntil and validAfter.
     */
    function validateUserOp(PackedUserOperation calldata userOp, bytes32 userOpHash) external view returns (uint256) {
        bytes calldata sig = userOp.signature;
        // The caller is the account (Safe7579 calls through the Safe), and it is the account of this operation.
        if (userOp.sender != msg.sender || sig.length < HEAD) return SIG_VALIDATION_FAILED;
        // Nonce: validator (160 bits), lane (32), sequence (64).
        if (uint32(userOp.nonce >> 64) != 0) return SIG_VALIDATION_FAILED;

        uint256 depth = uint8(sig[0]);
        uint256 proofEnd = HEAD + depth * 32;
        if (depth > MAX_DEPTH || sig.length < proofEnd) return SIG_VALIDATION_FAILED;

        uint48 validAfter = uint48(bytes6(sig[1:7]));
        uint48 validUntil = uint48(bytes6(sig[7:13]));
        // ERC-4337 reads a validUntil of 0 as "forever": it is refused here, like every window over MAX_WINDOW.
        if (validUntil == 0 || validUntil < validAfter || validUntil - validAfter > MAX_WINDOW) {
            return SIG_VALIDATION_FAILED;
        }

        bytes32 root = userOpHash;
        for (uint256 at = HEAD; at < proofEnd; at += 32) {
            root = _hashPair(root, bytes32(sig[at:at + 32]));
        }

        bytes calldata signatures = sig[proofEnd:];
        if (!_oneLayout(signatures, ISafeOwnerCheck(msg.sender).getThreshold())) return SIG_VALIDATION_FAILED;

        bytes memory preimage = approvalPreimage(root, validAfter, validUntil);
        try ISafeOwnerCheck(msg.sender).checkSignatures(keccak256(preimage), preimage, signatures) {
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

    /// A node hashes 64 bytes and a userOpHash 96, so no node passes for a leaf.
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
     * (v 1) and eth_sign (v over 30) are not approvals of this kind. Nobody can lengthen the signature to burn gas, except
     * inside a contract signature, whose owner contract reads it (Candide's known issue K-01).
     */
    function _oneLayout(bytes calldata signatures, uint256 threshold) private pure returns (bool) {
        uint256 end = threshold * 65;
        if (signatures.length < end) return false;
        for (uint256 slot; slot < threshold; ++slot) {
            uint8 v = uint8(signatures[slot * 65 + 64]);
            if (v == 0) {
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
